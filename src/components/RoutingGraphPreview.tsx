import { useMemo } from 'react';
import {
  computeRoutingLayout,
  type RoutingGraphLink,
  type RoutingGraphStep,
} from '../shared/routingGraph';

export function RoutingGraphPreview({
  steps,
  links,
  selectedStepCode,
  onSelectStep,
  constraintGroupId,
}: {
  steps: RoutingGraphStep[];
  links: RoutingGraphLink[];
  selectedStepCode?: string | null;
  onSelectStep?: (stepCode: string) => void;
  constraintGroupId?: string | null;
}) {
  const layout = useMemo(
    () => computeRoutingLayout(steps, links, constraintGroupId),
    [steps, links, constraintGroupId],
  );

  if (steps.length === 0) {
    return (
      <div className="border border-[var(--ln)] rounded bg-[var(--sf-2)] p-4 text-xs text-[var(--mu)] text-center">
        Add steps to preview the routing network.
      </div>
    );
  }

  return (
    <div className="border border-[var(--ln)] rounded bg-[var(--sf-2)] overflow-auto p-2">
      <div className="text-[11px] font-semibold text-[var(--mu)] mb-1.5 px-1">
        Graph preview (click a step to select)
      </div>
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block"
        role="img"
        aria-label="Routing network graph preview"
      >
        <defs>
          <marker
            id="pp-routing-arrow"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--mu)" />
          </marker>
        </defs>

        {layout.edges.map((e, i) => (
          <g key={`${e.from}-${e.to}-${i}`}>
            <path
              d={e.path}
              fill="none"
              stroke="var(--mu)"
              strokeWidth="1.5"
              markerEnd="url(#pp-routing-arrow)"
            />
            <rect
              x={e.lx - Math.max(16, e.label.length * 3.1)}
              y={e.ly - 9}
              width={Math.max(32, e.label.length * 6.2)}
              height={13}
              rx={3}
              fill="var(--sf)"
              stroke="var(--ln)"
              strokeWidth="0.75"
            />
            <text
              x={e.lx}
              y={e.ly + 0.5}
              textAnchor="middle"
              dominantBaseline="middle"
              fontSize="9"
              fill="var(--ink)"
              className="font-num"
            >
              {e.label}
            </text>
          </g>
        ))}

        {layout.nodes.map((n) => {
          const isSelected = Boolean(
            selectedStepCode && selectedStepCode.trim().toUpperCase() === n.step_code,
          );
          return (
            <g
              key={n.step_code}
              transform={`translate(${n.x}, ${n.y})`}
              onClick={() => onSelectStep?.(n.step_code)}
              style={{ cursor: onSelectStep ? 'pointer' : 'default' }}
            >
              <rect
                width={n.w}
                height={n.h}
                rx={6}
                fill="var(--sf)"
                stroke={isSelected ? 'var(--info)' : n.is_constraint ? 'var(--bad)' : 'var(--ln)'}
                strokeWidth={isSelected || n.is_constraint ? 2 : 1.25}
              />
              <text
                x={8}
                y={16}
                fontSize="10"
                fontWeight="700"
                fill="var(--ink)"
                className="font-num"
              >
                {n.step_code}
              </text>
              {n.is_constraint && (
                <>
                  <rect
                    x={n.w - 60}
                    y={6}
                    width={54}
                    height={14}
                    rx={3}
                    fill="var(--bad-bg)"
                    stroke="var(--bad)"
                    strokeWidth="0.75"
                  />
                  <text
                    x={n.w - 33}
                    y={13.5}
                    textAnchor="middle"
                    dominantBaseline="middle"
                    fontSize="8.5"
                    fontWeight="600"
                    fill="var(--bad)"
                  >
                    Constraint
                  </text>
                </>
              )}
              <text x={8} y={31} fontSize="10.5" fill="var(--ink)">
                {n.name.length > 20 ? `${n.name.slice(0, 19)}…` : n.name}
              </text>
              <text x={8} y={45} fontSize="9.5" fill="var(--mu)">
                {n.group_label.length > 22 ? `${n.group_label.slice(0, 21)}…` : n.group_label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
