/**
 * Unified, versioned app & instruction catalog.
 * Source of truth for the Telegram bot (via GET /api/public/app-catalog) and
 * mirrored on the subscription page. No secrets; only public links and steps.
 */
export type CatalogLang = 'ru' | 'en' | 'de' | 'es' | 'fr' | 'zh';
export type CatalogPlatform = 'ios' | 'android' | 'windows' | 'macos' | 'linux' | 'androidtv' | 'appletv';

export interface CatalogApp {
  id: string;
  name: string;
  priority: number;
  platforms: CatalogPlatform[];
  mobileRecommended: boolean;
  /** Verified protocol support; anything unverified is intentionally omitted. */
  protocols: {
    xrayJson: boolean;
    jsonArray: boolean;
    reality: boolean;
    xhttp: boolean;
    hysteria2: boolean;
    awg3: boolean;
  };
  deepLink: string | null;
  links: Partial<Record<CatalogPlatform | 'site', string>>;
  steps: Record<CatalogLang, string[]>;
  notes?: Partial<Record<CatalogLang, string>>;
}

export const APP_CATALOG_VERSION = 1;
export const APP_CATALOG_UPDATED_AT = '2026-12-23T00:00:00.000Z';

const L = (ru: string[], en: string[], de: string[], es: string[], fr: string[], zh: string[]): Record<CatalogLang, string[]> => ({
  ru, en, de, es, fr, zh,
});

export const APP_CATALOG: CatalogApp[] = [
  {
    id: 'incy',
    name: 'INCY',
    priority: 1,
    platforms: ['ios', 'android', 'macos', 'windows', 'linux', 'androidtv', 'appletv'],
    mobileRecommended: true,
    protocols: { xrayJson: true, jsonArray: true, reality: true, xhttp: true, hysteria2: true, awg3: true },
    deepLink: null,
    links: {
      ios: 'https://apps.apple.com/app/incy/id6756943388',
      android: 'https://play.google.com/store/apps/details?id=llc.itdev.incy',
      site: 'https://github.com/INCY-DEV/incy-platforms',
    },
    steps: L(
      ['Установи INCY из App Store, Google Play или с GitHub.', 'Нажми «Скопировать ссылку» — ссылка уже в буфере.', 'В INCY нажми «+» → «Добавить из буфера».', 'Выбери сервер и включи VPN. Для AWG 3.1 используй iOS/Android.'],
      ['Install INCY from the App Store, Google Play or GitHub.', 'Tap "Copy link" — the link is now on your clipboard.', 'In INCY tap "+" → "Add from clipboard".', 'Pick a server and turn on the VPN. For AWG 3.1 use iOS/Android.'],
      ['Installiere INCY aus dem App Store, Google Play oder von GitHub.', 'Tippe auf „Link kopieren“ — der Link liegt in der Zwischenablage.', 'Tippe in INCY auf „+“ → „Aus Zwischenablage hinzufügen“.', 'Wähle einen Server und aktiviere das VPN. Für AWG 3.1 nutze iOS/Android.'],
      ['Instala INCY desde App Store, Google Play o GitHub.', 'Pulsa «Copiar enlace» — el enlace queda en el portapapeles.', 'En INCY pulsa «+» → «Añadir desde el portapapeles».', 'Elige un servidor y activa la VPN. Para AWG 3.1 usa iOS/Android.'],
      ['Installe INCY depuis l’App Store, Google Play ou GitHub.', 'Appuie sur « Copier le lien » — le lien est dans le presse-papiers.', 'Dans INCY, appuie sur « + » → « Ajouter depuis le presse-papiers ».', 'Choisis un serveur et active le VPN. Pour AWG 3.1, utilise iOS/Android.'],
      ['从 App Store、Google Play 或 GitHub 安装 INCY。', '点击“复制链接”，链接会进入剪贴板。', '在 INCY 中点击“+” → “从剪贴板添加”。', '选择服务器并开启 VPN。AWG 3.1 仅支持 iOS/Android。'],
    ),
    notes: {
      ru: 'AWG 3.1: только iOS/Android. Desktop INCY импортирует Xray/HY2-профили.',
      en: 'AWG 3.1: iOS/Android only. Desktop INCY imports Xray/HY2 profiles.',
    },
  },
  {
    id: 'happ',
    name: 'Happ',
    priority: 2,
    platforms: ['ios', 'android', 'windows', 'macos', 'linux', 'androidtv', 'appletv'],
    mobileRecommended: true,
    protocols: { xrayJson: true, jsonArray: true, reality: true, xhttp: false, hysteria2: true, awg3: false },
    deepLink: 'happ',
    links: {
      site: 'https://happ.info',
      ios: 'https://apps.apple.com/us/app/happ-proxy-utility/id6504287215',
      android: 'https://play.google.com/store/apps/details?id=com.happproxy',
    },
    steps: L(
      ['Установи Happ с happ.info, из App Store или Google Play.', 'Нажми «Скопировать ссылку» — ссылка уже в буфере.', 'В Happ нажми «+» → «Добавить подписку» и вставь ссылку.', 'Выбери сервер и подключись. Для AWG 3.1 открой INCY.'],
      ['Install Happ from happ.info, the App Store or Google Play.', 'Tap "Copy link" — the link is now on your clipboard.', 'In Happ tap "+" → "Add subscription" and paste the link.', 'Pick a server and connect. For AWG 3.1 use INCY.'],
      ['Installiere Happ von happ.info, aus dem App Store oder Google Play.', 'Tippe auf „Link kopieren“ — der Link liegt in der Zwischenablage.', 'Tippe in Happ auf „+“ → „Abonnement hinzufügen“ und füge den Link ein.', 'Wähle einen Server und verbinde dich. Für AWG 3.1 nutze INCY.'],
      ['Instala Happ desde happ.info, App Store o Google Play.', 'Pulsa «Copiar enlace» — el enlace queda en el portapapeles.', 'En Happ pulsa «+» → «Añadir suscripción» y pega el enlace.', 'Elige un servidor y conéctate. Para AWG 3.1 usa INCY.'],
      ['Installe Happ depuis happ.info, l’App Store ou Google Play.', 'Appuie sur « Copier le lien » — le lien est dans le presse-papiers.', 'Dans Happ, appuie sur « + » → « Ajouter un abonnement » et colle le lien.', 'Choisis un serveur et connecte-toi. Pour AWG 3.1, utilise INCY.'],
      ['从 happ.info、App Store 或 Google Play 安装 Happ。', '点击“复制链接”，链接会进入剪贴板。', '在 Happ 中点击“+” → “添加订阅”并粘贴链接。', '选择服务器并连接。AWG 3.1 请使用 INCY。'],
    ),
    notes: {
      ru: 'XHTTP не заявлен в документации Happ — для XHTTP выбирай INCY или V2Box.',
      en: 'XHTTP is not documented by Happ — use INCY or V2Box for XHTTP.',
    },
  },
  {
    id: 'v2box',
    name: 'V2Box',
    priority: 3,
    platforms: ['ios', 'android', 'macos'],
    mobileRecommended: true,
    protocols: { xrayJson: true, jsonArray: false, reality: true, xhttp: false, hysteria2: true, awg3: false },
    deepLink: null,
    links: {
      site: 'https://v2box.app',
      ios: 'https://apps.apple.com/us/app/v2box-v2ray-client/id6446814690',
      android: 'https://play.google.com/store/apps/details?id=dev.hexasoftware.v2box',
    },
    steps: L(
      ['Установи V2Box из App Store или Google Play.', 'Нажми «Скопировать ссылку» — ссылка уже в буфере.', 'В V2Box нажми «+» → «Добавить из буфера».', 'Выбери сервер и подключись. Для AWG 3.1 используй INCY.'],
      ['Install V2Box from the App Store or Google Play.', 'Tap "Copy link" — the link is now on your clipboard.', 'In V2Box tap "+" → "Add from clipboard".', 'Pick a server and connect. For AWG 3.1 use INCY.'],
      ['Installiere V2Box aus dem App Store oder Google Play.', 'Tippe auf „Link kopieren“ — der Link liegt in der Zwischenablage.', 'Tippe in V2Box auf „+“ → „Aus Zwischenablage hinzufügen“.', 'Wähle einen Server und verbinde dich. Für AWG 3.1 nutze INCY.'],
      ['Instala V2Box desde App Store o Google Play.', 'Pulsa «Copiar enlace» — el enlace queda en el portapapeles.', 'En V2Box pulsa «+» → «Añadir desde el portapapeles».', 'Elige un servidor y conéctate. Para AWG 3.1 usa INCY.'],
      ['Installe V2Box depuis l’App Store ou Google Play.', 'Appuie sur « Copier le lien » — le lien est dans le presse-papiers.', 'Dans V2Box, appuie sur « + » → « Ajouter depuis le presse-papiers ».', 'Choisis un serveur et connecte-toi. Pour AWG 3.1, utilise INCY.'],
      ['从 App Store 或 Google Play 安装 V2Box。', '点击“复制链接”，链接会进入剪贴板。', '在 V2Box 中点击“+” → “从剪贴板添加”。', '选择服务器并连接。AWG 3.1 请使用 INCY。'],
    ),
    notes: {
      ru: 'V2Box в Play содержит рекламу и встроенные покупки. Импорт массива Auto и XHTTP проверяй на устройстве.',
      en: 'V2Box on Play contains ads and in-app purchases. Verify Auto array and XHTTP import on device.',
    },
  },
];

export function publicAppCatalog() {
  return {
    version: APP_CATALOG_VERSION,
    updatedAt: APP_CATALOG_UPDATED_AT,
    apps: APP_CATALOG,
  };
}
