import type { NextConfig } from 'next';

const isDev = process.env.NODE_ENV === 'development';

const nextConfig: NextConfig = {
  // Static export for production installer; dev server runs normally
  ...(isDev ? {} : { output: 'export' }),
  // Playwright піднімає ВЛАСНИЙ екземпляр dev-сервера поруч зі звичайним (:3002 проти :3001).
  // Два `next dev` в одній теці не можуть ділити `.next`, тож E2E-екземпляр отримує свою.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  // Dev-сервер довіряє лише `localhost`: сторінка, відкрита через 127.0.0.1, не отримує HMR
  // (WebSocket відхилено) і не гідрується (форма входу шле GET). А заміри швидкодії ходять саме на 127.0.0.1
  // (CLAUDE.md, правило 4: `localhost` на Windows додає ~213 мс на connect).
  allowedDevOrigins: ['127.0.0.1'],
  trailingSlash: true,
  images: { unoptimized: true },
  transpilePackages: ['@sto/shared', '@sto/ui'],
  // `next dev`/`next build` нагадують лише про апгрейди БЕЗПЕКИ (не про кожен реліз). 'security' —
  // і так дефолт Next 16.5; явно, щоб апгрейд next не перемкнув політику мовчки. Офлайн безпечно:
  // перевірка advisory (registry.npmjs.org, таймаут 10 с) іде лише в `next dev` і в `next build`
  // під агентом, збій мережі — попередження, не помилка; у статичний експорт не потрапляє.
  // Під агентом знайдене advisory ЗУПИНЯЄ команду (exit 1) з інструкцією; повтор у межах 5 хв
  // проходить. `false` вимикає нагадування й блок у apps/web/AGENTS.md (у .gitignore).
  experimental: { agentUpgrade: 'security' },
  env: {
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000',
  },
};

export default nextConfig;
