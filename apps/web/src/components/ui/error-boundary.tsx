import { Component, type ReactNode } from 'react';

/** Catches a render crash and offers a reload instead of leaving a blank screen. */
export class AppErrorBoundary extends Component<{ children: ReactNode; compact?: boolean }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error('Render error:', error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className={this.props.compact ? 'py-16' : 'flex min-h-[60vh] items-center justify-center p-6'}>
        <div className="mx-auto max-w-sm space-y-3 text-center">
          <p className="text-lg font-semibold">Something went wrong on this page</p>
          <p className="text-sm text-[var(--color-muted-foreground)]">Reloading usually fixes it. Your matches and scores are safe.</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex h-10 items-center justify-center rounded-md border border-[var(--color-primary)] bg-[var(--color-primary)] px-4 text-sm font-semibold text-white hover:opacity-90"
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}
