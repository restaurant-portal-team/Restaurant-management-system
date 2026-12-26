import platingAvifLarge from '../../assets/auth/plating-1600.avif';
import platingWebpLarge from '../../assets/auth/plating-1600.webp';
import platingAvifSmall from '../../assets/auth/plating-800.avif';
import platingWebpSmall from '../../assets/auth/plating-800.webp';
import diningRoomAvifLarge from '../../assets/auth/dining-room-1600.avif';
import diningRoomWebpLarge from '../../assets/auth/dining-room-1600.webp';
import diningRoomAvifSmall from '../../assets/auth/dining-room-800.avif';
import diningRoomWebpSmall from '../../assets/auth/dining-room-800.webp';
import serviceAvifLarge from '../../assets/auth/service-1600.avif';
import serviceWebpLarge from '../../assets/auth/service-1600.webp';
import serviceAvifSmall from '../../assets/auth/service-800.avif';
import serviceWebpSmall from '../../assets/auth/service-800.webp';
import signatureAvifLarge from '../../assets/auth/signature-1600.avif';
import signatureWebpLarge from '../../assets/auth/signature-1600.webp';
import signatureAvifSmall from '../../assets/auth/signature-800.avif';
import signatureWebpSmall from '../../assets/auth/signature-800.webp';
import eveningAvifLarge from '../../assets/auth/evening-1600.avif';
import eveningWebpLarge from '../../assets/auth/evening-1600.webp';
import eveningAvifSmall from '../../assets/auth/evening-800.avif';
import eveningWebpSmall from '../../assets/auth/evening-800.webp';

/**
 * Authentication showcase slides (Maintenance Phase 4). The five photographs are self-hosted Vite assets (licences and
 * sources in src/assets/auth/CREDITS.md); each slide's gradient shows while its photo loads or if it fails.
 */
export interface AuthSlideImage {
  /** Same-origin URLs produced by the Vite bundle (never a third-party hotlink). */
  avif: string;
  webp: string;
  avifSmall: string;
  webpSmall: string;
}

export interface AuthSlide {
  id: string;
  caption: string;
  detail: string;
  /** Meaningful alternative text for the photograph. */
  alt: string;
  /** Fallback art direction: a warm gradient that also sits behind the photograph while it loads. */
  gradient: string;
  /** CSS object-position that keeps the subject in frame on wide (mobile/tablet) banners. */
  focus: string;
  image?: AuthSlideImage;
}

export const AUTH_SLIDES: readonly AuthSlide[] = [
  {
    id: 'plating',
    caption: 'Every plate leaves the pass on time.',
    detail: 'New, preparing and ready tickets for the kitchen in one calm view.',
    alt: 'A chef finishing a plated dish with tweezers in a professional kitchen.',
    gradient: 'radial-gradient(120% 90% at 18% 12%, #e9a23b8c, transparent 55%), linear-gradient(135deg, #3a2418, #120c09)',
    focus: '35% 68%',
    image: { avif: platingAvifLarge, webp: platingWebpLarge, avifSmall: platingAvifSmall, webpSmall: platingWebpSmall },
  },
  {
    id: 'dining-room',
    caption: 'Your dining room, table by table.',
    detail: 'QR ordering links each guest order to the right table.',
    alt: 'A warmly lit restaurant dining room with exposed brick walls and hanging lights.',
    gradient: 'radial-gradient(110% 80% at 82% 18%, #ee8a4e80, transparent 55%), linear-gradient(160deg, #2a1a12, #0d0907)',
    focus: '50% 55%',
    image: { avif: diningRoomAvifLarge, webp: diningRoomWebpLarge, avifSmall: diningRoomAvifSmall, webpSmall: diningRoomWebpSmall },
  },
  {
    id: 'service',
    caption: 'Ready means served, not waiting.',
    detail: 'Waiters see what is ready to serve the moment the kitchen marks it.',
    alt: 'Plated dishes lined up on a stack of plates at the kitchen pass, ready for service.',
    gradient: 'radial-gradient(120% 90% at 30% 85%, #c4501a99, transparent 60%), linear-gradient(135deg, #24170f, #0f0a08)',
    focus: '50% 60%',
    image: { avif: serviceAvifLarge, webp: serviceWebpLarge, avifSmall: serviceAvifSmall, webpSmall: serviceWebpSmall },
  },
  {
    id: 'signature',
    caption: 'A menu worth photographing.',
    detail: 'Dish photos, prices and availability, kept up to date by the owner.',
    alt: 'An elegantly plated fine-dining dish on a cream plate over dark linen.',
    gradient: 'radial-gradient(100% 80% at 70% 70%, #f2a5776b, transparent 55%), linear-gradient(150deg, #1f1712, #0b0807)',
    focus: '45% 50%',
    image: { avif: signatureAvifLarge, webp: signatureWebpLarge, avifSmall: signatureAvifSmall, webpSmall: signatureWebpSmall },
  },
  {
    id: 'evening',
    caption: 'Stock, sales and staff, at a glance.',
    detail: 'Recipes deduct inventory exactly once, and low stock raises an alert.',
    alt: 'Restaurant tables set for the evening under warm pendant lights, with wine bottles on the shelves.',
    gradient: 'radial-gradient(120% 90% at 20% 80%, #a33f1699, transparent 58%), linear-gradient(135deg, #1c120d, #0a0706)',
    focus: '50% 60%',
    image: { avif: eveningAvifLarge, webp: eveningWebpLarge, avifSmall: eveningAvifSmall, webpSmall: eveningWebpSmall },
  },
];
