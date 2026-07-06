import { Link, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  BarChart3,
  CalendarClock,
  Hash,
  PanelLeftClose,
  PanelLeftOpen,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { cn } from "@/lib/utils";

const NAV = [
  { to: "/", icon: Activity, label: "Runs" },
  { to: "/generated-specs", icon: Sparkles, label: "Test report" },
  { to: "/stats", icon: BarChart3, label: "Statistics" },
  { to: "/automation", icon: CalendarClock, label: "Automation" },
  { to: "/environments", icon: Hash, label: "Environments" },
] as const;

function NavLinks({ collapsed, onNavigate }: { collapsed?: boolean; onNavigate?: () => void }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return (
    <nav className="flex flex-col gap-1 text-sm">
      {NAV.map((item) => {
        const active = pathname === item.to;
        return (
          <Link
            key={item.to}
            to={item.to}
            onClick={onNavigate}
            title={collapsed ? item.label : undefined}
            className={cn(
              "flex items-center gap-2.5 rounded-md px-2.5 py-2 transition",
              active
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              collapsed && "justify-center px-2",
            )}
          >
            <item.icon className="h-4 w-4 shrink-0" />
            {!collapsed && <span className="truncate">{item.label}</span>}
          </Link>
        );
      })}
    </nav>
  );
}

function AgentReadyCard() {
  return (
    <div className="rounded-lg border border-border bg-card/50 p-3 text-xs text-muted-foreground">
      <div className="mb-1 flex items-center gap-1.5 font-medium text-foreground">
        <Zap className="h-3.5 w-3.5 text-primary" />
        Agent ready
      </div>
      Playwright runner connected · Chromium 131
    </div>
  );
}

// Desktop sidebar (hidden below md; the mobile drawer takes over there).
export function AppSidebar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  return (
    <aside
      className={cn(
        "relative hidden shrink-0 flex-col border-r border-sidebar-border bg-sidebar p-3 transition-[width] duration-200 md:flex",
        collapsed ? "w-[68px]" : "w-60",
      )}
    >
      <div className={cn("flex items-center gap-2 px-1", collapsed && "flex-col")}>
        <img
          src="/logo_no_bg.png"
          alt="Pixie"
          className="h-8 w-8 shrink-0 rounded-lg object-contain"
        />
        {!collapsed && (
          <div className="font-display text-lg font-semibold tracking-tight">Pixie</div>
        )}
        <button
          onClick={onToggle}
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          className={cn(
            "rounded-md p-1 text-muted-foreground transition hover:bg-accent hover:text-foreground",
            !collapsed && "ml-auto",
          )}
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" />
          ) : (
            <PanelLeftClose className="h-4 w-4" />
          )}
        </button>
      </div>

      <div className="mt-6">
        <NavLinks collapsed={collapsed} />
      </div>

      {!collapsed && (
        <div className="mt-auto">
          <AgentReadyCard />
        </div>
      )}
    </aside>
  );
}

// Mobile slide-in drawer (shown below md via a hamburger in the header).
export function MobileSidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <div
      className={cn(
        "fixed inset-0 z-50 md:hidden",
        open ? "pointer-events-auto" : "pointer-events-none",
      )}
      aria-hidden={!open}
    >
      <div
        onClick={onClose}
        className={cn(
          "absolute inset-0 bg-background/70 backdrop-blur-sm transition-opacity",
          open ? "opacity-100" : "opacity-0",
        )}
      />
      <aside
        className={cn(
          "absolute left-0 top-0 flex h-full w-64 max-w-[80vw] flex-col border-r border-sidebar-border bg-sidebar p-3 shadow-xl transition-transform duration-200",
          open ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="flex items-center gap-2 px-1">
          <img
            src="/logo_no_bg.png"
            alt="Pixie"
            className="h-8 w-8 shrink-0 rounded-lg object-contain"
          />
          <div className="font-display text-lg font-semibold tracking-tight">Pixie</div>
          <button
            onClick={onClose}
            aria-label="Close menu"
            className="ml-auto rounded-md p-1 text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-6">
          <NavLinks onNavigate={onClose} />
        </div>

        <div className="mt-auto">
          <AgentReadyCard />
        </div>
      </aside>
    </div>
  );
}
