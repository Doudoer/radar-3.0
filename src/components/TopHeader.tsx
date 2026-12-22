import React from 'react';
import { NavScreen } from '../types';
import { useTheme } from '../hooks/useTheme';
import { NotificationCenter } from './NotificationCenter';
import type { AdvisorNotificationItem } from '../utils/advisorNotifications';

interface TopHeaderProps {
  currentScreen: NavScreen;
  selectedOrderCode?: string;
  onNavigate: (screen: NavScreen) => void;
  onOpenSearch: () => void;
  onLogout: () => void;
  onToggleMobileMenu: () => void;
  onOpenNewOrder?: () => void;
  notifications?: AdvisorNotificationItem[];
  userRole?: string;
  unreadCount?: number;
  onToggleYardPortal?: () => void;
}

const SCREEN_METADATA: Record<string, { title: string; category: string; icon: string }> = {
  dashboard: { title: 'Dashboard', category: 'General', icon: 'grid_view' },
  ordenes: { title: 'Lista de Órdenes', category: 'Operaciones', icon: 'inventory_2' },
  taller: { title: 'Lista de Órdenes', category: 'Operaciones', icon: 'inventory_2' },
  mi_trabajo: { title: 'Mi trabajo de hoy', category: 'Operaciones', icon: 'task_alt' },
  calendario_entregas: { title: 'Calendario de entregas', category: 'Operaciones', icon: 'calendar_month' },
  inventario: { title: 'Inventario & HOLD', category: 'Almacén', icon: 'sell' },
  piezas: { title: 'Inventario & HOLD', category: 'Almacén', icon: 'sell' },
  hold: { title: 'Inventario & HOLD', category: 'Almacén', icon: 'sell' },
  clientes: { title: 'Clientes CRM', category: 'Comercial', icon: 'group' },
  crm: { title: 'Clientes CRM', category: 'Comercial', icon: 'group' },
  solicitudes_web: { title: 'Solicitudes web', category: 'Comercial', icon: 'support_agent' },
  reclamos: { title: 'Reclamos', category: 'Atención', icon: 'error_outline' },
  reembolsos: { title: 'Reembolsos', category: 'Finanzas', icon: 'currency_exchange' },
  mis_operaciones: { title: 'Mis Operaciones', category: 'Operaciones', icon: 'assignment_ind' },
  relacion_semanal: { title: 'Relación Semanal', category: 'Finanzas & Nómina', icon: 'domain' },
  finanzas: { title: 'Relación Semanal', category: 'Finanzas & Nómina', icon: 'domain' },
  sistema: { title: 'Sistema', category: 'Administración', icon: 'settings' },
  configuracion: { title: 'Sistema', category: 'Administración', icon: 'settings' },
  ayuda: { title: 'Sistema', category: 'Administración', icon: 'help_outline' },
  usuarios: { title: 'Usuarios', category: 'Seguridad', icon: 'manage_accounts' },
  directorio: { title: 'Usuarios', category: 'Seguridad', icon: 'manage_accounts' },
  interchange: { title: 'Interchange', category: 'Administración', icon: 'sync_alt' },
  perfil: { title: 'Perfil', category: 'Personal', icon: 'account_circle' },
  llamadas: { title: 'Conversaciones & Llamadas', category: 'Operaciones', icon: 'forum' },
  'order-detail': { title: 'Detalle de Orden', category: 'Operaciones', icon: 'receipt_long' },
};

export const TopHeader: React.FC<TopHeaderProps> = ({
  currentScreen,
  selectedOrderCode,
  onNavigate,
  onOpenSearch,
  onLogout,
  onToggleMobileMenu,
  onOpenNewOrder,
  notifications = [],
  userRole,
  onToggleYardPortal,
}) => {
  const { toggleTheme, isDark } = useTheme();

  const meta = SCREEN_METADATA[currentScreen] || {
    title: 'Radar',
    category: 'Sistema',
    icon: 'radar',
  };

  const isOrderDetail = currentScreen === 'order-detail' && Boolean(selectedOrderCode);
  const displayTitle = isOrderDetail ? selectedOrderCode! : meta.title;
  const displayCategory = isOrderDetail ? 'Orden' : meta.category;
  const displayIcon = isOrderDetail ? 'receipt_long' : meta.icon;

  return (
    <header className="horizon-topbar sticky top-0 z-30 shrink-0 w-full flex justify-between items-center px-3 sm:px-6 lg:px-8 transition-all gap-2 sm:gap-4">
      {/* Left: Mobile Menu Toggle & Brand */}
      <div className="flex md:hidden items-center gap-2.5 min-w-0 flex-1">
        <button
          type="button"
          onClick={onToggleMobileMenu}
          className="text-[var(--text-secondary)] hover:text-cyan-400 p-2 rounded-xl hover:bg-[var(--bg-card)] transition-colors cursor-pointer"
          aria-label="Abrir menú"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[24px]">menu</span>
        </button>
        <div className="flex items-center gap-2 min-w-0">
          <div className="hidden sm:flex w-8 h-8 rounded-lg bg-gradient-to-br from-cyan-500/20 to-blue-600/20 border border-cyan-500/30 items-center justify-center text-cyan-400 shadow-sm">
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">{displayIcon}</span>
          </div>
          <span className="font-bold text-sm text-[var(--text-heading)] truncate">{displayTitle}</span>
        </div>
      </div>

      {/* Left: Desktop Breadcrumb & Title */}
      <div className="horizon-header-title hidden md:flex items-center gap-3.5 min-w-0">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-cyan-500/15 via-blue-500/10 to-indigo-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-400 shadow-[0_0_15px_rgba(6,182,212,0.18)] shrink-0">
          <span aria-hidden="true" className="material-symbols-outlined text-[22px]">{displayIcon}</span>
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)] leading-none mb-1">
            <button
              type="button"
              onClick={() => onNavigate('dashboard')}
              className="hover:text-cyan-400 transition-colors cursor-pointer flex items-center gap-1"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[13px] text-cyan-400">radar</span>
              <span>Radar</span>
            </button>
            <span aria-hidden="true" className="text-[var(--text-secondary)]">/</span>
            <span className="px-1.5 py-0.5 rounded bg-cyan-500/10 text-cyan-300 font-mono text-[10px] border border-cyan-500/20">
              {displayCategory}
            </span>
          </div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl lg:text-2xl font-black text-[var(--text-heading)] tracking-tight truncate">
              {displayTitle}
            </h1>
          </div>
        </div>
      </div>

      {/* Right Side: Command Island with Search, Actions & Profile */}
      <div className="horizon-header-tools flex items-center gap-1.5 sm:gap-2 min-[1400px]:gap-2.5 min-w-0 max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {/* Spotlight Query Search Bar */}
        <div className="horizon-header-search hidden 2xl:block relative w-64 min-w-0 group">
          <span aria-hidden="true" className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-cyan-400/80 text-[18px] group-hover:text-cyan-300 transition-colors pointer-events-none drop-shadow-[0_0_6px_rgba(34,211,238,0.4)]">
            search
          </span>
          <input
            type="text"
            onClick={onOpenSearch}
            readOnly
            aria-label="Búsqueda global"
            aria-keyshortcuts="/"
            title="Buscar en Radar (/ o ⌘K)"
            placeholder="Buscar en Radar..."
            className="w-full py-2 pl-9 pr-12 cursor-pointer transition-all"
          />
          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1 pointer-events-none">
            <kbd className="font-mono text-[9px] font-bold border border-cyan-500/30 rounded-md px-1.5 py-0.5 bg-[var(--bg-card)] text-cyan-300 shadow-sm">
              ⌘K
            </kbd>
          </div>
        </div>

        {/* Mobile Search Icon Button */}
        <button
          type="button"
          onClick={onOpenSearch}
          className="inline-flex lg:hidden shrink-0 p-2 text-[var(--text-secondary)] hover:text-cyan-400 hover:bg-[var(--bg-primary)] rounded-xl transition-colors cursor-pointer"
          aria-label="Buscar"
          title="Buscar en Radar"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[20px]">search</span>
        </button>
        <button
          type="button"
          onClick={onOpenSearch}
          className="hidden lg:inline-flex 2xl:hidden shrink-0 p-2 text-[var(--text-secondary)] hover:text-cyan-400 hover:bg-[var(--bg-primary)] rounded-xl transition-colors cursor-pointer"
          aria-label="Buscar"
          title="Buscar en Radar"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[20px]">search</span>
        </button>

        {/* Theme Toggle Button */}
        <button
          type="button"
          onClick={toggleTheme}
          title={isDark ? 'Cambiar a Modo Claro' : 'Cambiar a Modo Oscuro'}
          className="horizon-icon-button shrink-0 hover:rotate-12 transition-transform cursor-pointer"
          aria-label={isDark ? 'Activar modo claro' : 'Activar modo oscuro'}
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[19px]">
            {isDark ? 'light_mode' : 'dark_mode'}
          </span>
        </button>

        {/* Deployable Notification Center */}
        <NotificationCenter notifications={notifications} />

        {/* New Order CTA */}
        {onOpenNewOrder && (
          <button
            type="button"
            onClick={onOpenNewOrder}
            aria-label="Nueva Orden"
            aria-keyshortcuts="N"
            title="Nueva orden (tecla N)"
            className="hidden sm:inline-flex shrink-0 items-center gap-1.5 py-2 px-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold transition-all cursor-pointer shadow-sm active:scale-95"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[17px]">add_circle</span>
            <span className="hidden xl:inline">Nueva Orden</span>
          </button>
        )}

        {/* Yard Portal Button for Admin */}
        {userRole === 'admin' && onToggleYardPortal && (
          <button
            type="button"
            onClick={onToggleYardPortal}
            title="Abrir Portal de Yarda"
            className="hidden min-[1800px]:inline-flex items-center gap-1.5 py-2 px-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 text-xs font-mono font-bold transition-all cursor-pointer shadow-sm active:scale-95"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[17px] text-amber-400">agriculture</span>
            <span>Vista Yarda</span>
          </button>
        )}

        {/* Divider */}
        <div className="hidden sm:block h-6 w-px bg-[var(--border-subtle)] mx-0.5 shrink-0" />

        {/* Logout Button */}
        <button
          type="button"
          onClick={onLogout}
          title="Cerrar sesión segura"
          aria-label="Cerrar sesión"
          className="w-9 h-9 shrink-0 rounded-xl border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 hover:text-rose-300 transition-all cursor-pointer flex items-center justify-center shadow-sm active:scale-95"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[17px]">logout</span>
        </button>
      </div>
    </header>
  );
};
