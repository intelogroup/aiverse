import { Component, type ErrorInfo, type ReactNode } from "react";
import { recordWorldEvent } from "../../lib/telemetry/blackbox";

/**
 * Guard for one optional part of the scene (a villa, a cast figure, a street prop). A failed asset fetch (CDN 404, parse error) drops
 * that part and is recorded, instead of reaching the app-level ErrorBoundary and replacing the whole console with the error page.
 * Renders nothing on failure, so it is safe inside the r3f Canvas.
 */
export class SceneBoundary extends Component<{ name: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error, info: ErrorInfo): void {
    recordWorldEvent("scene.part_failed", { part: this.props.name, message: error.message, componentStack: (info.componentStack ?? "").slice(0, 400) });
  }
  render(): ReactNode { return this.state.failed ? null : this.props.children; }
}
