#!/usr/bin/env python3
"""
Agente ligero de limpieza para el host del VPS (Dokploy / RADAR).
- Ejecuta prune seguro de imágenes Docker y caché de builds (por defecto > 48 horas),
  sin tocar contenedores activos ni volúmenes de base de datos/uploads.
- Limpia carpetas antiguas de /root/radar-releases conservando las 3 más recientes y
  elimina respaldos pesados (dump SQL, archivos, fuente) de las conservadas más viejas.
- Reporta diagnóstico de espacio (docker system df, tamaño de subdirectorios de
  /var/lib/docker, logs de contenedor y journal) para explicar cuándo el disco no baja.

Uso en el VPS:
  MAINTENANCE_SECRET=tu_secreto HOST=172.18.0.1 PORT=9898 python3 scripts/vps-docker-prune-agent.py

POST /prune?deep=1 omite el filtro de antigüedad y elimina TODAS las imágenes sin usar
(incluidas las de rollback); nunca toca contenedores activos ni volúmenes.

Variables opcionales: IMAGE_PRUNE_AGE_HOURS (48), KEEP_RELEASES (3), FULL_KEEP_RELEASES (2).
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hmac
import json
import os
import re
import shutil
import subprocess
import time
from urllib.parse import parse_qs, urlparse

PORT = int(os.environ.get('PORT', '9898'))
HOST = os.environ.get('HOST', '172.18.0.1')
SECRET = os.environ.get('MAINTENANCE_SECRET', '').strip()
RELEASES_DIR = os.environ.get('RADAR_RELEASES_DIR', '/root/radar-releases')
KEEP_RELEASES = max(2, int(os.environ.get('KEEP_RELEASES', '3')))
FULL_KEEP_RELEASES = max(1, int(os.environ.get('FULL_KEEP_RELEASES', '2')))
IMAGE_PRUNE_AGE_HOURS = max(1, int(os.environ.get('IMAGE_PRUNE_AGE_HOURS', '48')))
HEAVY_ARTIFACTS = ('source', 'source.tar', 'database.sql.gz', 'database.sha256', 'files.tar.gz', 'build.log')
SHA_DIR_RE = re.compile(r'^[0-9a-f]{40}$')

if not SECRET:
    raise SystemExit('Falta MAINTENANCE_SECRET en variables de entorno.')


def dir_size_bytes(path: str) -> int:
    total = 0
    for root, _dirs, files in os.walk(path, followlinks=False):
        for name in files:
            fp = os.path.join(root, name)
            try:
                if not os.path.islink(fp):
                    total += os.path.getsize(fp)
            except OSError:
                pass
    return total


def strip_heavy_artifacts(release_dir: str) -> int:
    freed = 0
    for name in HEAVY_ARTIFACTS:
        target = os.path.join(release_dir, name)
        if os.path.islink(target) or not os.path.exists(target):
            continue
        try:
            if os.path.isdir(target):
                freed += dir_size_bytes(target)
                shutil.rmtree(target, ignore_errors=False)
            else:
                freed += os.path.getsize(target)
                os.unlink(target)
        except OSError:
            continue
    return freed


def disk_snapshot() -> dict:
    try:
        usage = shutil.disk_usage(RELEASES_DIR if os.path.isdir(RELEASES_DIR) else '/')
        return {'freeBytes': usage.free, 'totalBytes': usage.total}
    except OSError:
        return {}


JOURNAL_UNITS = {'K': 1024, 'M': 1024 ** 2, 'G': 1024 ** 3, 'T': 1024 ** 4}


def du_bytes(path: str):
    try:
        proc = subprocess.run(['du', '-xsk', path], capture_output=True, text=True, timeout=60)
        if proc.returncode != 0 or not proc.stdout.strip():
            return None
        return int(proc.stdout.split()[0]) * 1024
    except Exception:
        return None


def container_logs_bytes():
    base = '/var/lib/docker/containers'
    if not os.path.isdir(base):
        return None
    total = 0
    try:
        for name in os.listdir(base):
            log_path = os.path.join(base, name, f'{name}-json.log')
            if os.path.isfile(log_path) and not os.path.islink(log_path):
                total += os.path.getsize(log_path)
        return total
    except OSError:
        return None


def journal_bytes():
    try:
        proc = subprocess.run(['journalctl', '--disk-usage'], capture_output=True, text=True, timeout=20)
        match = re.search(r'([\d.]+)\s*([KMGT]?)i?B', proc.stdout or '')
        if not match:
            return None
        return int(float(match.group(1)) * JOURNAL_UNITS.get(match.group(2), 1))
    except Exception:
        return None


def space_report() -> dict:
    return {
        'dirs': [
            {'path': f'/var/lib/docker/{subdir}', 'bytes': du_bytes(f'/var/lib/docker/{subdir}')}
            for subdir in ('overlay2', 'buildkit', 'volumes', 'containers', 'image')
        ],
        'jsonLogsBytes': container_logs_bytes(),
        'journalBytes': journal_bytes(),
    }


def prune_old_releases() -> dict:
    if not os.path.isdir(RELEASES_DIR):
        return {'removedCount': 0, 'keptCount': 0, 'freedBytes': 0, 'strippedCount': 0, 'strippedBytes': 0}

    entries = []
    now = time.time()
    for name in os.listdir(RELEASES_DIR):
        if not SHA_DIR_RE.match(name):
            continue
        full = os.path.join(RELEASES_DIR, name)
        if not os.path.isdir(full) or os.path.islink(full):
            continue
        try:
            mtime = os.path.getmtime(full)
            entries.append((mtime, name, full))
        except OSError:
            continue

    # Más recientes primero
    entries.sort(key=lambda item: item[0], reverse=True)
    to_keep = entries[:KEEP_RELEASES]
    candidates = entries[KEEP_RELEASES:]

    removed_count = 0
    freed_bytes = 0
    fresh_names = set()
    for mtime, _name, full in candidates:
        # Nunca borrar una carpeta modificada en las últimas 2 horas (por seguridad ante deploys en curso)
        if (now - mtime) < 7200:
            to_keep.append((mtime, _name, full))
            fresh_names.add(_name)
            continue
        size = dir_size_bytes(full)
        shutil.rmtree(full, ignore_errors=False)
        removed_count += 1
        freed_bytes += size

    # Las releases conservadas más viejas pierden respaldos pesados (dump SQL + archivos + fuente).
    to_keep.sort(key=lambda item: item[0], reverse=True)
    stripped_count = 0
    stripped_bytes = 0
    for _mtime, name, full in to_keep[FULL_KEEP_RELEASES:]:
        if name in fresh_names:
            continue
        stripped = strip_heavy_artifacts(full)
        if stripped > 0:
            stripped_count += 1
            stripped_bytes += stripped

    return {
        'removedCount': removed_count,
        'keptCount': len(to_keep),
        'freedBytes': freed_bytes,
        'strippedCount': stripped_count,
        'strippedBytes': stripped_bytes,
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def check_auth(self) -> bool:
        provided = (self.headers.get('x-maintenance-secret') or '').strip()
        if not provided or not hmac.compare_digest(provided, SECRET):
            self.send_json(401, {'message': 'Secreto inválido'})
            return False
        return True

    def do_GET(self) -> None:  # noqa: N802
        if not self.check_auth():
            return
        if urlparse(self.path).path == '/stats':
            try:
                proc = subprocess.run(
                    ['docker', 'system', 'df'],
                    capture_output=True,
                    text=True,
                    timeout=30,
                    check=True,
                )
                self.send_json(200, {'ok': True, 'output': proc.stdout.strip(), 'spaceReport': space_report()})
            except Exception as exc:
                self.send_json(500, {'message': str(exc)})
            return
        self.send_json(404, {'message': 'Ruta no encontrada'})

    def do_POST(self) -> None:  # noqa: N802
        if not self.check_auth():
            return
        parsed = urlparse(self.path)
        if parsed.path == '/prune':
            deep = (parse_qs(parsed.query).get('deep', ['0'])[0] or '').lower() in ('1', 'true', 'yes')
            try:
                disk_before = disk_snapshot()
                df_before = subprocess.run(
                    ['docker', 'system', 'df'],
                    capture_output=True,
                    text=True,
                    timeout=30,
                ).stdout.strip()
                img_cmd = ['docker', 'image', 'prune', '-af']
                bld_cmd = ['docker', 'builder', 'prune', '-af']
                if not deep:
                    img_cmd.extend(['--filter', f'until={IMAGE_PRUNE_AGE_HOURS}h'])
                    bld_cmd.extend(['--filter', f'until={IMAGE_PRUNE_AGE_HOURS}h'])
                img = subprocess.run(
                    img_cmd,
                    capture_output=True,
                    text=True,
                    timeout=300,
                    check=True,
                )
                bld = subprocess.run(
                    bld_cmd,
                    capture_output=True,
                    text=True,
                    timeout=300,
                    check=True,
                )
                releases = prune_old_releases()
                disk_after = disk_snapshot()
                df_after = subprocess.run(
                    ['docker', 'system', 'df'],
                    capture_output=True,
                    text=True,
                    timeout=30,
                ).stdout.strip()
                self.send_json(
                    200,
                    {
                        'ok': True,
                        'deep': deep,
                        'imagesOutput': img.stdout.strip(),
                        'builderOutput': bld.stdout.strip(),
                        'releasesRemoved': releases['removedCount'],
                        'releasesKept': releases['keptCount'],
                        'releasesBytesFreed': releases['freedBytes'],
                        'releasesStripped': releases['strippedCount'],
                        'releasesBytesStripped': releases['strippedBytes'],
                        'imageAgeHours': IMAGE_PRUNE_AGE_HOURS,
                        'systemDfBefore': df_before,
                        'systemDfAfter': df_after,
                        'diskBefore': disk_before,
                        'diskAfter': disk_after,
                        'spaceReport': space_report(),
                    },
                )
            except Exception as exc:
                self.send_json(500, {'message': str(exc)})
            return
        self.send_json(404, {'message': 'Ruta no encontrada'})


if __name__ == '__main__':
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f'[RADAR VPS Prune Agent] Escuchando en http://{HOST}:{PORT}', flush=True)
    server.serve_forever()
