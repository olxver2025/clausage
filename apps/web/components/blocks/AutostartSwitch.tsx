"use client";

import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import type { ToolId } from "@clausage/core";
import { useId, useState, useTransition } from "react";
import { setAutostart } from "@/app/actions";

export interface AutostartView {
  enabled: boolean;
  /** what the agent is sent with, e.g. "Claude Code (Haiku)" */
  via: string;
  /** one line on what happens next / what happened last */
  status?: string;
  error?: string;
}

/** The "start the next 5-hour window automatically" toggle on a limit card. */
export function AutostartSwitch({ tool, view }: { tool: ToolId; view: AutostartView }) {
  const [on, setOn] = useState(view.enabled);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-3 rounded-[var(--radius)] border border-line px-3 py-2.5">
      <div className="min-w-0">
        <div id={`${id}-label`} className="text-xs font-medium text-fg-2">
          Auto-start next window
        </div>
        <p id={`${id}-desc`} className="mt-0.5 text-xs leading-relaxed text-pretty text-fg-3">
          When a 5-hour window resets, send one short message with {view.via} so the next window starts right away instead of waiting for your next request.
        </p>
        {on && view.status && !pending && <p className="mt-1 text-xs text-fg-2">{view.status}</p>}
        {(error ?? (on && view.error)) && (
          <p role="status" className="mt-1 text-xs text-warning">
            {error ?? view.error}
          </p>
        )}
      </div>
      <Switch
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-desc`}
        checked={on}
        onCheckedChange={(v) => {
          setOn(v);
          setError(null);
          startTransition(async () => {
            const r = await setAutostart(tool, v);
            if (!r.ok) {
              setOn(!v);
              setError(r.error);
            }
          });
        }}
      >
        <SwitchThumb />
      </Switch>
    </div>
  );
}
