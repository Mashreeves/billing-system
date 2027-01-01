import { useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Activity,
  AlertTriangle,
  BarChart2,
  ChevronDown,
  ClipboardList,
  CreditCard,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  Router as RouterIcon,
  Server,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Ticket,
  UserCog,
  Users,
  Wifi,
  X,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useAdminLive } from '../lib/live';
import { useTheme } from '../lib/theme';
import type { AdminRouterRow, ApiEnvelope } from '../types/api';
import { useToast } from './ToastProvider';

const SIDEBAR_STORAGE_KEY = 'wifi_admin_sidebar_collapsed';

const ROUTE_TITLES: Record<string, string> = {
  '/': 'Overview',
  '/online': 'Online Now',
  '/attention': 'Needs Attention',
  '/needs-attention': 'Needs Attention',
  '/tether': 'Tether & Reviews',
  '/users': 'Users',
  '/transactions': 'Transactions',
  '/sessions': 'Sessions',
  '/packages': 'Packages',
  '/pricing': 'Pricing & Portal',
  '/vouchers': 'Vouchers',
  '/routers': 'Routers',
  '/notifications': 'Notifications',
  '/reports': 'Reports',
  '/security': 'Account & Security',
  '/audit': 'Audit Log',
  '/staff': 'Staff Management',
  '/system': 'System Posture',
};

function getInitials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'AD';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function SidebarNav({
  isOwner,
  collapsed = false,
  onNavigate,
}: {
  isOwner: boolean;
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `nav-item${isActive ? ' active' : ''}`;

  const itemProps = (label: string) => ({
    className: linkClass,
    onClick: onNavigate,
    title: collapsed ? label : undefined,
  });

  return (
    <nav className="sidebar-nav" aria-label="Admin Navigation">
      <div className="nav-group-label">Monitor</div>
      <NavLink to="/" end {...itemProps('Overview')}>
        <LayoutDashboard size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Overview</span>
      </NavLink>
      <NavLink to="/online" {...itemProps('Online Now')}>
        <Radio size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Online Now</span>
      </NavLink>
      <NavLink to="/attention" {...itemProps('Needs Attention')}>
        <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Needs Attention</span>
      </NavLink>
      <NavLink to="/tether" {...itemProps('Tether & Reviews')}>
        <ShieldAlert size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Tether &amp; Reviews</span>
      </NavLink>
      <NavLink to="/users" {...itemProps('Users')}>
        <Users size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Users</span>
      </NavLink>

      <div className="nav-group-label">Operations</div>
      <NavLink to="/transactions" {...itemProps('Transactions')}>
        <CreditCard size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Transactions</span>
      </NavLink>
      <NavLink to="/sessions" {...itemProps('Sessions')}>
        <Activity size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Sessions</span>
      </NavLink>
      <NavLink to="/packages" {...itemProps('Packages')}>
        <Package size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Packages</span>
      </NavLink>
      <NavLink to="/pricing" {...itemProps('Pricing & Portal')}>
        <SlidersHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Pricing &amp; Portal</span>
      </NavLink>
      <NavLink to="/vouchers" {...itemProps('Vouchers')}>
        <Ticket size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Vouchers</span>
      </NavLink>
      <NavLink to="/routers" {...itemProps('Routers')}>
        <RouterIcon size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Routers</span>
      </NavLink>
      <NavLink to="/notifications" {...itemProps('Notifications')}>
        <MessageSquare size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Notifications</span>
      </NavLink>

      <div className="nav-group-label">Insights &amp; Admin</div>
      <NavLink to="/reports" {...itemProps('Reports')}>
        <BarChart2 size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Reports</span>
      </NavLink>
      <NavLink to="/security" {...itemProps('Account & Security')}>
        <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="nav-label">Account &amp; Security</span>
      </NavLink>

      {isOwner && (
        <>
          <NavLink to="/audit" {...itemProps('Audit Log')}>
            <ClipboardList size={16} strokeWidth={1.75} aria-hidden="true" />
            <span className="nav-label">Audit Log</span>
          </NavLink>
          <NavLink to="/staff" {...itemProps('Staff')}>
            <UserCog size={16} strokeWidth={1.75} aria-hidden="true" />
            <span className="nav-label">Staff</span>
          </NavLink>
          <NavLink to="/system" {...itemProps('System Posture')}>
            <Server size={16} strokeWidth={1.75} aria-hidden="true" />
            <span className="nav-label">System Posture</span>
          </NavLink>
        </>
      )}
    </nav>
  );
}

export function AppShell() {
  const { admin, isOwner, logout } = useAuth();
  const { status: liveStatus } = useAdminLive();
  const { theme, toggleTheme } = useTheme();
  const { notify } = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const routerHealthQuery = useQuery<AdminRouterRow[]>({
    queryKey: ['admin', 'routers'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<AdminRouterRow[]>>('/api/admin/routers');
      return res.data;
    },
    enabled: Boolean(admin),
    staleTime: 30_000,
    retry: false,
  });

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage restrictions
      }
      return next;
    });
  };

  const handleLogout = async () => {
    await logout();
    notify({ title: 'Signed out', description: 'Your admin session has been closed.', variant: 'info' });
    navigate('/login', { replace: true });
  };

  const liveLabel =
    liveStatus === 'live'
      ? 'Live'
      : liveStatus === 'reconnecting'
        ? 'Reconnecting'
        : 'Polling';

  const currentPageTitle = ROUTE_TITLES[location.pathname] ?? 'Operations Console';
  const activeRouters = (routerHealthQuery.data ?? []).filter((r) => r.isActive);
  const onlineRouters = activeRouters.filter((r) => r.status === 'ONLINE').length;
  const routerStatusTone =
    activeRouters.length === 0
      ? ''
      : onlineRouters === activeRouters.length
        ? ' healthy'
        : ' degraded';

  return (
    <div className="shell">
      <aside className={`sidebar${collapsed ? ' collapsed' : ''}`} aria-label="Sidebar">
        <div className="sidebar-top">
          <div className="sidebar-brand">
            <div className="brand-mark" aria-hidden="true">
              <Wifi size={18} strokeWidth={1.75} />
            </div>
            <div className="brand-text">
              <strong className="brand-title">WiFi Billing</strong>
              <span className="brand-subtitle">ISP Operations</span>
            </div>
          </div>

          <button
            type="button"
            className="icon-btn desktop-only"
            onClick={toggleCollapsed}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? (
              <PanelLeftOpen size={16} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <PanelLeftClose size={16} strokeWidth={1.75} aria-hidden="true" />
            )}
          </button>
        </div>

        <SidebarNav isOwner={isOwner} collapsed={collapsed} />

        <div className="sidebar-footer">
          <a
            href="/portal"
            className="nav-item muted-link"
            title={collapsed ? 'Customer Portal' : undefined}
          >
            <Wifi size={16} strokeWidth={1.75} aria-hidden="true" />
            <span className="nav-label">Customer Portal</span>
          </a>
        </div>
      </aside>

      <div className="shell-main">
        <header className="topbar">
          <div className="topbar-left">
            <Dialog.Root open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
              <Dialog.Trigger asChild>
                <button
                  type="button"
                  className="icon-btn mobile-only"
                  aria-label="Open navigation menu"
                >
                  <Menu size={20} aria-hidden="true" />
                </button>
              </Dialog.Trigger>
              <Dialog.Portal>
                <Dialog.Overlay className="drawer-overlay" />
                <Dialog.Content className="drawer-content" aria-describedby={undefined}>
                  <div className="drawer-header">
                    <div className="sidebar-brand compact">
                      <div className="brand-mark" aria-hidden="true">
                        <Wifi size={18} strokeWidth={1.75} />
                      </div>
                      <Dialog.Title className="brand-title">WiFi Billing Admin</Dialog.Title>
                    </div>
                    <Dialog.Close asChild>
                      <button type="button" className="icon-btn" aria-label="Close navigation menu">
                        <X size={18} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </Dialog.Close>
                  </div>
                  <SidebarNav isOwner={isOwner} onNavigate={() => setMobileMenuOpen(false)} />
                  <div className="sidebar-footer">
                    <a href="/portal" className="nav-item muted-link">
                      <Wifi size={16} strokeWidth={1.75} aria-hidden="true" />
                      <span>Customer Portal</span>
                    </a>
                  </div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>

            <span className="topbar-title">{currentPageTitle}</span>
          </div>

          <div className="topbar-right">
            {routerHealthQuery.data && (
              <Link
                to="/routers"
                className={`router-health-pill hide-sm${routerStatusTone}`}
                title="View router and RADIUS NAS status"
              >
                <span className="live-dot" aria-hidden="true" />
                <span>
                  Routers {onlineRouters}/{activeRouters.length}
                </span>
              </Link>
            )}

            <span
              className={`live-pill live-${liveStatus}`}
              title={
                liveStatus === 'live'
                  ? 'Connected via Socket.IO for live updates'
                  : 'Automatic polling fallback active'
              }
            >
              <span className="live-dot" aria-hidden="true" />
              <span>{liveLabel}</span>
            </span>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
            >
              {theme === 'dark' ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
              <span className="hide-xs">{theme === 'dark' ? 'Light' : 'Dark'}</span>
            </button>

            {admin && (
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button type="button" className="user-trigger">
                    <span className="user-avatar" aria-hidden="true">
                      {getInitials(admin.name)}
                    </span>
                    <div className="user-meta hide-xs">
                      <span className="user-name">{admin.name}</span>
                      <span className="user-email">{admin.email}</span>
                    </div>
                    <span className={`role-pill role-${admin.effectiveRole.toLowerCase()}`}>
                      {admin.effectiveRole}
                    </span>
                    <ChevronDown size={14} aria-hidden="true" />
                  </button>
                </DropdownMenu.Trigger>

                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="dropdown-content" align="end" sideOffset={8}>
                    <div className="dropdown-header">
                      <strong>{admin.name}</strong>
                      <span>{admin.email}</span>
                    </div>
                    <DropdownMenu.Separator className="dropdown-sep" />
                    <DropdownMenu.Item
                      className="dropdown-item"
                      onSelect={() => navigate('/security')}
                    >
                      <ShieldCheck size={15} aria-hidden="true" />
                      <span>Account &amp; Password</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Separator className="dropdown-sep" />
                    <DropdownMenu.Item className="dropdown-item danger" onSelect={handleLogout}>
                      <LogOut size={15} aria-hidden="true" />
                      <span>Sign Out</span>
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            )}
          </div>
        </header>

        <main className="page-container">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
