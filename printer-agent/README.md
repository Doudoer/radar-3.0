# Radar Printer Agent (Brother QL-800)

Agente ligero en Python que corre en la PC de oficina conectada por USB a la impresora térmica **Brother QL-800**. Consulta la cola de Radar cada 2 segundos, genera la etiqueta térmica de `696px` de ancho (rollo continuo de 62mm) con código QR a la izquierda y textos legibles (Pieza, VIN, Ubicación) a la derecha, imprime con corte automático (`cut=True`) y reporta el resultado a Radar.

---

## 1. Configuración en el backend de Radar (Docker local)

1. En [compose.desktop.yml](../compose.desktop.yml) ya viene configurado `PRINTER_TOKEN` con valor por defecto `radar-desktop-printer-token` (puedes sobreescribirlo en tu `.env` con `openssl rand -hex 32`).
2. Aplica la migración `046_print_jobs.sql` y reinicia `app` en tu stack Docker local:
   ```bash
   docker compose -f compose.desktop.yml --profile tools run --rm migrate
   docker compose -f compose.desktop.yml up -d app web
   ```

---

## 2. Instalación del agente (Linux y Windows)

Requiere **Python 3.10+**.

```bash
cd printer-agent
python3 -m venv .venv
```

### Activar entorno virtual e instalar dependencias

**Linux / macOS:**
```bash
source .venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt
```

**Windows (PowerShell):**
```powershell
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
```

### Configurar `.env`

```bash
cp .env.example .env
```

Edita `printer-agent/.env`:
```env
RADAR_API_URL=http://127.0.0.1:3000
PRINTER_TOKEN=tu_token_generado
PRINTER_MODEL=QL-800
PRINTER_IDENTIFIER=usb://0x04f9:0x209b
LABEL_SIZE=62
POLL_INTERVAL_SECONDS=2
DRY_RUN=false
```

> **Tip de prueba sin impresora física:** Cambia `DRY_RUN=true` y ejecuta `python agent.py`. Cada etiqueta enviada desde Radar se guardará como PNG en `printer-agent/preview/label_<id>.png` y se marcará como `printed`.

---

## 3. Configuración USB y arranque automático en Linux

### A) Regla `udev` para acceso USB sin root (Brother QL-800)

Crea `/etc/udev/rules.d/99-brother-ql800.rules`:

```udev
SUBSYSTEM=="usb", ATTR{idVendor}=="04f9", ATTR{idProduct}=="209b", MODE="0666", GROUP="plugdev"
```

Recarga `udev` y reconecta el cable USB de la QL-800:

```bash
sudo udevadm control --reload-rules
sudo udevadm trigger
```

Verifica que Linux detecta la impresora:
```bash
lsusb | grep 04f9:209b
```

> **Nota:** Si el módulo del kernel `usblp` toma control del puerto USB e impide el acceso a `pyusb`, descarga el módulo temporalmente (`sudo rmmod usblp`) o usa `PRINTER_IDENTIFIER=file:///dev/usb/lp0` y `PRINTER_BACKEND=linux_kernel`.

### B) Servicio en segundo plano con `systemd`

Crea `/etc/systemd/system/radar-printer-agent.service` (ajusta `User` y las rutas absolutas):

```ini
[Unit]
Description=Radar Brother QL-800 Remote Print Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=oficina
WorkingDirectory=/ruta/a/Radar/printer-agent
ExecStart=/ruta/a/Radar/printer-agent/.venv/bin/python /ruta/a/Radar/printer-agent/agent.py
Restart=always
RestartSec=5
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
```

Habilita y arranca el servicio:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now radar-printer-agent
sudo systemctl status radar-printer-agent
journalctl -u radar-printer-agent -f
```

---

## 4. Configuración USB y arranque automático en Windows

### A) Driver USB para `pyusb` (Brother QL-800)

1. Conecta la **Brother QL-800** por USB y enciéndela (apaga el modo **Editor Lite** si el LED `Editor Lite` está encendido: mantén pulsado el botón hasta que se apague).
2. Descarga [Zadig](https://zadig.akeo.ie/), abre `Options -> List All Devices`, selecciona **QL-800** (`04F9:209B`) e instala el driver **WinUSB** (o `libusb-win32`).
3. Prueba manualmente en PowerShell:
   ```powershell
   cd C:\Radar\printer-agent
   .\.venv\Scripts\python.exe agent.py
   ```

### B) Arranque automático en segundo plano (Programador de Tareas)

Puedes registrar una tarea programada con `pythonw.exe` (sin ventana de consola) que arranque al iniciar sesión o al arrancar Windows:

```powershell
$Action = New-ScheduledTaskAction `
  -Execute "C:\Radar\printer-agent\.venv\Scripts\pythonw.exe" `
  -Argument "C:\Radar\printer-agent\agent.py" `
  -WorkingDirectory "C:\Radar\printer-agent"

$Trigger = New-ScheduledTaskTrigger -AtStartup
$Settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 0)

Register-ScheduledTask `
  -TaskName "RadarPrinterAgent" `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -RunLevel Highest
```

Alternativamente, puedes usar [NSSM](https://nssm.cc/) para instalarlo como servicio nativo de Windows:
```powershell
nssm install RadarPrinterAgent "C:\Radar\printer-agent\.venv\Scripts\python.exe" "C:\Radar\printer-agent\agent.py"
nssm set RadarPrinterAgent AppDirectory "C:\Radar\printer-agent"
nssm start RadarPrinterAgent
```
