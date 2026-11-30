import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import {
  clearRuntimeErrors,
  formatRealError,
  reportRuntimeError,
  subscribeRuntimeErrors,
  type CapturedError,
} from '../lib/errorReporting';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  errorMessage: string | null;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { errorMessage: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      errorMessage: formatRealError(error),
    };
  }

  componentDidCatch(error: Error): void {
    const formatted = formatRealError(error);
    console.error('React render error:', error);
    reportRuntimeError(formatted);
  }

  render() {
    if (this.state.errorMessage) {
      return (
        <div className="min-h-screen bg-slate-50 px-4 py-10 text-slate-900">
          <div className="mx-auto max-w-[480px] rounded-2xl border border-red-300 bg-white p-5 shadow-xs space-y-3">
            <h1 className="text-lg font-bold text-red-900">Something broke</h1>
            <p className="break-words rounded-xl bg-red-50 p-3 font-mono text-xs text-red-950">
              {this.state.errorMessage}
            </p>
            <button
              type="button"
              onClick={() => this.setState({ errorMessage: null })}
              className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#0F766E] px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800"
            >
              Reload view
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export const GlobalErrorStrip: React.FC = () => {
  const [errors, setErrors] = useState<CapturedError[]>([]);

  useEffect(() => {
    return subscribeRuntimeErrors(setErrors);
  }, []);

  if (errors.length === 0) {
    return null;
  }

  const latest = errors[errors.length - 1];

  return (
    <div
      role="alert"
      className="fixed inset-x-0 bottom-0 z-50 border-t border-red-300 bg-red-50 px-3 py-2 text-xs text-red-950 shadow-lg"
    >
      <div className="mx-auto flex max-w-[960px] items-center justify-between gap-2">
        <p className="min-w-0 flex-1 break-words font-mono">{latest.message}</p>
        <button
          type="button"
          onClick={clearRuntimeErrors}
          aria-label="Dismiss error"
          className="inline-flex min-h-[32px] min-w-[32px] shrink-0 items-center justify-center rounded-lg text-red-800 hover:bg-red-100"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
