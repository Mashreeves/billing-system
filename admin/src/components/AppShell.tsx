import { useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  ChevronDown,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Wifi,
  X,
} from 'lucide-react';
import { useAuth } from '../lib/auth';
import { useTheme } from '../lib/theme';
import { useToast } from './ToastProvider';

function SidebarNav({
  isOwner,
  onNavigate,
}: {
  isOwner: boolean;
  onNavigate?: () => void;
}) {
  return (
    <nav className="sidebar-nav" aria-label="Admin Navigation">
      <NavLink
        to="/"
        end
        className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
        onClick={onNavigate}
      >
        <LayoutDashboard size={18} aria-hidden="true" />
        <span>Overview</span>
      </NavLink>

      <NavLink
        to="/pricing"
        className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
        onClick={onNavigate}
      >
        <SlidersHorizontal size={18} aria-hidden="true" />
        <span>Pricing &amp; Portal</span>
      </NavLink>

      <NavLink
        to="/security"
        className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
        onClick={onNavigate}
      >
        <ShieldCheck size={18} aria-hidden="true" />
        <span>Account &amp; Security</span>
      </NavLink>

      {isOwner && (
        <NavLink
          to="/system"
          className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
          onClick={onNavigate}
        >
          <Server size={18} aria-hidden="true" />
          <span>System Posture</span>
        </NavLink>
      )}
    </nav>
  );
}

export function AppShell() {
  const { admin, isOwner, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { notify } = useToast();
  const navigate = useNavigate();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const handleLogout = async () => {
    await logout();
    notify({ title: 'Signed out', description: 'Your admin session has been closed.', variant: 'info' });
    navigate('/login', { replace: true });
  };

  return (
    <div className="shell">
      {/* Desktop Sidebar */}
      <aside className="sidebar" aria-label="Sidebar">
        <div className="sidebar-brand">
          <div className="brand-mark" aria-hidden="true">
            <Wifi size={20} />
          </div>
          <div>
            <strong className="brand-title">WiFi Billing Admin</strong>
            <span className="brand-subtitle">Operations Console</span>
          </div>
        </div>

        <SidebarNav isOwner={isOwner} />

        <div className="sidebar-footer">
          <a href="/portal" className="nav-item muted-link">
            <Wifi size={16} aria-hidden="true" />
            <span>Customer Portal</span>
          </a>
        </div>
      </aside>

      {/* Main Column */}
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
                        <Wifi size={18} />
                      </div>
                      <Dialog.Title className="brand-title">WiFi Billing Admin</Dialog.Title>
                    </div>
                    <Dialog.Close asChild>
                      <button type="button" className="icon-btn" aria-label="Close navigation menu">
                        <X size={20} aria-hidden="true" />
                      </button>
                    </Dialog.Close>
                  </div>
                  <SidebarNav isOwner={isOwner} onNavigate={() => setMobileMenuOpen(false)} />
                  <div className="sidebar-footer">
                    <a href="/portal" className="nav-item muted-link">
                      <Wifi size={16} aria-hidden="true" />
                      <span>Customer Portal</span>
                    </a>
                  </div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>

            <span className="mobile-brand-title mobile-only">WiFi Billing Admin</span>
          </div>

          <div className="topbar-right">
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
                    <div className="user-meta">
                      <span className="user-name">{admin.name}</span>
                      <span className="user-email hide-xs">{admin.email}</span>
                    </div>
                    <span className={`role-pill role-${admin.effectiveRole.toLowerCase()}`}>
                      {admin.effectiveRole}
                    </span>
                    <ChevronDown size={15} aria-hidden="true" />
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
                    <DropdownMenu.Item
                      className="dropdown-item danger"
                      onSelect={handleLogout}
                    >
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
