import { useState } from 'react';
import { Package } from 'lucide-react';

interface MaterialVisualProps {
  imageUrl: string | null;
  alt: string;
  sku: string;
  categoryName: string;
  className?: string;
}

export function MaterialVisual({
  imageUrl,
  alt,
  sku,
  categoryName,
  className = 'w-full aspect-[4/3]',
}: MaterialVisualProps) {
  const [failed, setFailed] = useState(false);

  if (imageUrl && !failed) {
    return (
      <div className={`relative overflow-hidden bg-slate-100 ${className}`}>
        <img
          src={imageUrl}
          alt={alt}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
        />
      </div>
    );
  }

  // Clean architectural vector schematic fallback for secondary catalog items
  const isBlock = sku.includes('BLK');
  return (
    <div
      className={`relative flex flex-col items-center justify-center overflow-hidden bg-slate-100 border-b border-slate-200 p-6 ${className}`}
    >
      <svg
        viewBox="0 0 180 120"
        className="w-40 h-28 text-slate-400"
        fill="none"
        aria-hidden="true"
      >
        <rect x="10" y="10" width="160" height="100" stroke="currentColor" strokeWidth="1" strokeDasharray="4 4" />
        {isBlock ? (
          <g stroke="#334155" strokeWidth="1.5" fill="#E2E8F0">
            <rect x="35" y="34" width="110" height="52" rx="2" />
            <rect x="47" y="44" width="36" height="32" rx="1" fill="#F8FAFC" />
            <rect x="97" y="44" width="36" height="32" rx="1" fill="#F8FAFC" />
          </g>
        ) : (
          <g stroke="#334155" strokeWidth="1.5" fill="#E2E8F0">
            <polygon points="30,45 125,25 150,40 55,60" />
            <polygon points="30,45 55,60 55,88 30,73" fill="#CBD5E1" />
            <polygon points="55,60 150,40 150,68 55,88" fill="#F1F5F9" />
          </g>
        )}
      </svg>
      <div className="mt-2 flex items-center gap-2 text-xs font-mono text-slate-500">
        <Package className="w-3.5 h-3.5" aria-hidden="true" />
        <span>{sku}</span>
        <span aria-hidden="true">·</span>
        <span>{categoryName}</span>
      </div>
    </div>
  );
}
