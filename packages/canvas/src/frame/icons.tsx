/**
 * Crisp 1.5px stroke Lucide-style SVG icons for `@chengzhiyi/pi-canvas`.
 * Zero external icon fonts or system emojis — 100% CSP-safe and crisp at any DPI.
 */
import React from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 20 20',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
});

export const IconCursor: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M5 3.5L15.2 10.1L10.3 11.2L8.4 16L5 3.5Z" />
  </svg>
);

export const IconHand: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M8.5 10.5V4.8a1.1 1.1 0 1 1 2.2 0v4.2m0-3.2a1.1 1.1 0 1 1 2.2 0v3.7m0-2.5a1.1 1.1 0 1 1 2.2 0v5.1a4.7 4.7 0 0 1-4.7 4.7H9.6a4.4 4.4 0 0 1-3.7-2L4.2 12a1.1 1.1 0 0 1 1.7-1.4L7.2 12V6.3a1.1 1.1 0 1 1 2.2 0" />
  </svg>
);

export const IconPlus: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M10 4.5V15.5M4.5 10H15.5" />
  </svg>
);

export const IconAssets: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="3" width="6" height="6" rx="1.6" />
    <rect x="11" y="3" width="6" height="6" rx="1.6" />
    <rect x="3" y="11" width="6" height="6" rx="1.6" />
    <rect x="11" y="11" width="6" height="6" rx="1.6" />
  </svg>
);

export const IconImage: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="3.5" width="14" height="13" rx="2.4" />
    <circle cx="7.5" cy="7.8" r="1.3" fill="currentColor" stroke="none" />
    <path d="M3.5 14L7.5 10.2L10.8 13.2L13.2 11L16.5 14" />
  </svg>
);

export const IconVideo: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="2.8" y="4.5" width="10.4" height="11" rx="2.2" />
    <path d="M13.2 8.2L17.2 6V14L13.2 11.8" />
  </svg>
);

export const IconAudio: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M4 8.5v3M7 6v8M10 4v12M13 6.5v7M16 8.5v3" />
  </svg>
);

export const IconText: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M4.5 5.2H15.5M10 5.2V15.5M7.5 15.5H12.5" />
  </svg>
);

export const IconDoc: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="4" y="2.8" width="12" height="14.4" rx="2.2" />
    <path d="M7 7.2H13M7 10.4H13M7 13.6H10.8" />
  </svg>
);

export const IconSketch: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M3.5 14.5L6.5 13.8L14.8 5.5a1.5 1.5 0 0 0-2.1-2.1L4.4 11.7L3.5 14.5Z" />
    <path d="M11.2 4.9L13.3 7" />
  </svg>
);

export const IconCube: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M10 2.8L16.2 6.3V13.7L10 17.2L3.8 13.7V6.3L10 2.8Z" />
    <path d="M10 10L16.2 6.3M10 10L3.8 6.3M10 10V17.2" />
  </svg>
);

export const IconSheet: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="3.5" width="14" height="13" rx="2.2" />
    <path d="M3 8H17M3 12.2H17M8.5 3.5V16.5" />
  </svg>
);

export const IconGroup: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="4" width="14" height="12" rx="2.4" strokeDasharray="3 2.2" />
  </svg>
);

export const IconLink: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M8.5 11.5L11.5 8.5M7.5 13.5l-1 1a2.6 2.6 0 0 1-3.7-3.7l1.5-1.5a2.6 2.6 0 0 1 3.7 0M12.5 6.5l1-1a2.6 2.6 0 0 1 3.7 3.7l-1.5 1.5a2.6 2.6 0 0 1-3.7 0" />
  </svg>
);

export const IconSparkles: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M10 2.8L11.6 7.4L16.2 9L11.6 10.6L10 15.2L8.4 10.6L3.8 9L8.4 7.4L10 2.8Z" />
    <path d="M15.4 3.4V5.6M14.3 4.5H16.5" />
  </svg>
);

export const IconChat: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M4 5.2A2.2 2.2 0 0 1 6.2 3h7.6A2.2 2.2 0 0 1 16 5.2v6.6a2.2 2.2 0 0 1-2.2 2.2H8.4L4.8 16.8V14H6.2A2.2 2.2 0 0 1 4 11.8V5.2Z" />
  </svg>
);

export const IconExternal: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M11 4H16V9M16 4L9.5 10.5M14.5 12V14.5A1.5 1.5 0 0 1 13 16H5.5A1.5 1.5 0 0 1 4 14.5V7A1.5 1.5 0 0 1 5.5 5.5H8" />
  </svg>
);

export const IconMaximize: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M4.5 8.5V4.5H8.5M15.5 8.5V4.5H11.5M4.5 11.5V15.5H8.5M15.5 11.5V15.5H11.5" />
  </svg>
);

export const IconCopy: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="7" y="7" width="9" height="9" rx="1.8" />
    <path d="M13 7V5.4A1.4 1.4 0 0 0 11.6 4H5.4A1.4 1.4 0 0 0 4 5.4v6.2A1.4 1.4 0 0 0 5.4 13H7" />
  </svg>
);

export const IconDownload: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M10 3.8V12.5M6.8 9.5L10 12.7L13.2 9.5M4 15.8H16" />
  </svg>
);

export const IconLock: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="4.5" y="9" width="11" height="7.5" rx="2" />
    <path d="M7 9V6.8a3 3 0 0 1 6 0V9" />
  </svg>
);

export const IconUnlock: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="4.5" y="9" width="11" height="7.5" rx="2" />
    <path d="M7 9V6.8a3 3 0 0 1 5.6-1.4" />
  </svg>
);

export const IconPin: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M12.5 3.8L16.2 7.5L13.8 9.9L12.6 12.6L7.4 7.4L10.1 6.2L12.5 3.8Z" />
    <path d="M10 10L4.2 15.8" />
  </svg>
);

export const IconTrash: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M4.5 6H15.5M8 6V4.2h4V6M6 6l.7 9.5a1.5 1.5 0 0 0 1.5 1.4h3.6a1.5 1.5 0 0 0 1.5-1.4L14 6" />
  </svg>
);

export const IconFit: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M3.8 7.2V4.5A.7.7 0 0 1 4.5 3.8H7.2M12.8 3.8h2.7a.7.7 0 0 1 .7.7v2.7M16.2 12.8v2.7a.7.7 0 0 1-.7.7h-2.7M7.2 16.2H4.5a.7.7 0 0 1-.7-.7v-2.7" />
    <rect x="7.5" y="7.5" width="5" height="5" rx="1" />
  </svg>
);

export const IconMap: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="4" width="14" height="12" rx="2" />
    <rect x="10.5" y="10" width="4.2" height="3.5" rx="0.8" fill="currentColor" fillOpacity="0.25" />
  </svg>
);

export const IconChevronDown: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M5.5 7.8L10 12.2L14.5 7.8" />
  </svg>
);

export const IconMore: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <circle cx="5" cy="10" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="10" cy="10" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="15" cy="10" r="1.2" fill="currentColor" stroke="none" />
  </svg>
);

export const IconClose: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5" />
  </svg>
);

export const IconSend: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M10 15.5V4.8M5.8 9L10 4.8L14.2 9" />
  </svg>
);

export const IconPlay: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" fill="currentColor" className={className} aria-hidden="true">
    <path d="M6.4 4.4L15.8 10L6.4 15.6V4.4Z" />
  </svg>
);

export const IconLayout: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="4" width="5" height="4.5" rx="1.2" />
    <rect x="12" y="4" width="5" height="4.5" rx="1.2" />
    <rect x="12" y="11.5" width="5" height="4.5" rx="1.2" />
    <path d="M8 6.2H12M10 6.2V13.8H12" />
  </svg>
);

export const IconTarget: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <circle cx="10" cy="10" r="6.5" />
    <circle cx="10" cy="10" r="2.2" />
    <path d="M10 1.8V4M10 16V18.2M1.8 10H4M16 10H18.2" />
  </svg>
);

export const IconFrame: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M6 2.8V17.2M14 2.8V17.2M2.8 6H17.2M2.8 14H17.2" />
  </svg>
);

export const IconEdges: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <circle cx="4.5" cy="14" r="2" />
    <circle cx="15.5" cy="6" r="2" />
    <path d="M6.5 14C10.5 14 9.5 6 13.5 6" />
  </svg>
);

export const IconAlignLeft: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M3.5 3.5V16.5" />
    <rect x="6" y="5" width="9.5" height="3.5" rx="1" />
    <rect x="6" y="11.5" width="6.5" height="3.5" rx="1" />
  </svg>
);

export const IconAlignCenter: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M10 3V17" />
    <rect x="4.5" y="5" width="11" height="3.5" rx="1" />
    <rect x="6.5" y="11.5" width="7" height="3.5" rx="1" />
  </svg>
);

export const IconAlignTop: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M3.5 3.5H16.5" />
    <rect x="5" y="6" width="3.5" height="9.5" rx="1" />
    <rect x="11.5" y="6" width="3.5" height="6.5" rx="1" />
  </svg>
);

export const IconGridArrange: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="3.5" y="3.5" width="5.2" height="5.2" rx="1.2" />
    <rect x="11.3" y="3.5" width="5.2" height="5.2" rx="1.2" />
    <rect x="3.5" y="11.3" width="5.2" height="5.2" rx="1.2" />
    <rect x="11.3" y="11.3" width="5.2" height="5.2" rx="1.2" />
  </svg>
);

