import React from 'react';
import { Cpu } from 'lucide-react';
import type { EngineId } from '../types';

export function getEngineBadgeText(
  engine: EngineId,
  options?: { offline?: boolean }
): string {
  switch (engine) {
    case 'bundle':
      return 'Trip Bundle · saved on your device';
    case 'nano':
      return options?.offline ? 'Nano · on device · offline' : 'Nano · on device';
    case 'cloud':
      return 'Cloud · online';
    case 'template':
      return 'Saved plan';
  }
}

interface EngineBadgeProps {
  engine: EngineId;
  compact?: boolean;
  offline?: boolean;
}

export const EngineBadge: React.FC<EngineBadgeProps> = ({
  engine,
  compact = false,
  offline = false,
}) => {
  return (
    <span
      className={`inline-flex items-center gap-1.5 font-medium text-slate-600 ${
        compact ? 'text-xs' : 'text-xs'
      }`}
    >
      <Cpu className="h-3.5 w-3.5 shrink-0 text-[#0F766E]" aria-hidden="true" />
      <span>{getEngineBadgeText(engine, { offline })}</span>
    </span>
  );
};
