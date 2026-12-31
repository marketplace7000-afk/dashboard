import { useState, useEffect } from 'react';
import { useActivityPing } from './utils/activityPing';
import {
  GaugeIcon, TagIcon, SealPercentIcon, ChatCircleTextIcon, PaperPlaneTiltIcon,
  GearIcon,
  CaretRightIcon, MegaphoneIcon,
  ListIcon, RobotIcon, ChatsCircleIcon, PulseIcon, CalendarCheckIcon, BinocularsIcon, WarehouseIcon, UsersThreeIcon, PackageIcon, PushPinIcon, WalletIcon, TargetIcon, ShoppingCartIcon, MoneyIcon
} from '@phosphor-icons/react';
import { AgentHosts } from './pages/AgentHosts';
import { Ostatki } from './pages/Ostatki';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { Prices } from './pages/Prices';
import { Reviews } from './pages/Reviews';
import { Chats } from './pages/Chats';
import { Settings } from './pages/Settings';
import { Ads } from './pages/Ads';
import { Competitors } from './pages/Competitors';
import { Cards } from './pages/Cards';
import { Finance } from './pages/Finance';
import { Purchase } from './pages/Purchase';
import { Deals } from './pages/Deals';
import { Rnp } from './pages/Rnp';
import { RnpActions } from './pages/RnpActions';
import { Plan } from './pages/Plan';
import { Payroll } from './pages/Payroll';
import { Sklad } from './pages/Sklad';
import { Access } from './pages/Access';
import { NotificationsBell } from './components/NotificationsBell';
import { AiChatBubble } from './components/AiChat';
import { prefetchAll } from './api/prefetch';
import { apiGet, setUnauthorizedHandler } from './api/http';
import { ROLE_LABEL, type Role } from './api/sklad';
import { noteSwallowed } from './utils/log';
import { loadUiState, startUiStateSync } from './utils/uiState';
import { ErrorBoundary } from './components/ErrorBoundary';

// Раздел «Склад» в архиве (18.10.2026): меню и страница скрыты, сервер тоже
// закрыт (api/_lib/sklad/archive.ts). Вернуть — false здесь и SKLAD_ENABLED=1 на сервере.
const SKLAD_ARCHIVED = true;

type Page = 'dashboard' | 'access' | 'sklad' | 'prices' | 'rnp' | 'actions' | 'plan' | 'payroll' | 'fbo' | 'reviews' | 'chats' | 'ads' | 'competitors' | 'cards' | 'finance' | 'purchase' | 'deals' | 'collectors' | 'settings';

// 25.09.2026: разделы «Прогноз закупок», «Маржинальность», «Распределение»,
// «ROI и алерты», «BI и финансы», «База знаний», «Себестоимость» удалены по
// просьбе клиента (писали прежние разработчики). Код страниц удалён из
// репозитория; серверные эндпоинты и сборщик не тронуты. Себестоимость
// берётся из листа «Склад» таблицы клиента: сборщик раз в 2 часа
// синхронизирует её в справочник (api/_lib/costs.ts, таблица главнее), и из
// него её читают «Цены» и экономика товара.
// 11.10.2026: раздел «Аналитика» удалён по просьбе клиента (страница и её
// компоненты LiveOzonAnalytics/LiveWbAnalytics убраны; данные — в «РНП»).

const NAV_TOP: { key: Page; Icon: any; label: string }[] = [
  { key: 'dashboard',   Icon: GaugeIcon,           label: 'Дашборд' },
  // 18.10.2026: учёт товара на складах и фулфилментах (замена таблицы «Склад (orig)»).
  // В архиве по решению владельца (см. SKLAD_ARCHIVED ниже) — пункт скрыт.
  ...(SKLAD_ARCHIVED ? [] : [{ key: 'sklad' as Page, Icon: WarehouseIcon, label: 'Склад' }]),
];
const NAV_AFTER_PROCUREMENT: { key: Page; Icon: any; label: string }[] = [
  { key: 'prices',      Icon: TagIcon,             label: 'Цены' },
  { key: 'reviews',     Icon: ChatCircleTextIcon,  label: 'Отзывы и вопросы' },
  { key: 'chats',       Icon: ChatsCircleIcon,     label: 'Чаты с покупателями' },
  // «Рука на пульсе» — по дням и товарам из API площадок (11.10.2026), замена РнП «Культуры Аналитики».
  { key: 'rnp',         Icon: PulseIcon,           label: 'РНП' },
  // 12.11.2026: календарь действий по карточкам (фото, тексты, цена, реклама, акции) — виден всем, галочки в «Доступах» нет.
  { key: 'actions',     Icon: CalendarCheckIcon,   label: 'РНП действия' },
  // 02.11.2026: план заказов по артикулам и месяцам вместо таблицы «AV План 2026».
  { key: 'plan',        Icon: TargetIcon,          label: 'План' },
  // 31.12.2026: расчёт оплаты — владелец, РОП и привязанные к ролям сотрудники (вкладка «Условия»), галочки в «Доступах» нет.
  { key: 'payroll',     Icon: MoneyIcon,           label: 'Зарплата' },
  // 26.10.2026: остатки на складах площадок по кластерам, поставки, где покупают.
  { key: 'fbo',         Icon: PackageIcon,         label: 'Остатки' },
  { key: 'ads',         Icon: MegaphoneIcon,       label: 'Реклама' },
  // 15.10.2026: конкуренты — отдельный раздел (привязка, позиции и рынок, советник по продажам).
  { key: 'competitors', Icon: BinocularsIcon,      label: 'Конкуренты' },
  // 31.10.2026: агент ведёт закреплённые карточки — только владелец, галочки в «Доступах» нет.
  { key: 'cards',       Icon: PushPinIcon,         label: 'Ведение карточек' },
  // 19.11.2026: платёжный календарь, инвесторы, кредиты — только владелец, галочки в «Доступах» нет.
  { key: 'finance',     Icon: WalletIcon,          label: 'Финансы' },
  // 19.11.2026: что, сколько и когда заказать в Китае — только владелец, галочки в «Доступах» нет.
  { key: 'purchase',    Icon: ShoppingCartIcon,    label: 'Закупки' },
  // 17.12.2026: агент ищет сильные скидки в выбранных категориях WB/Ozon → группа «Скидки» — только владелец.
  { key: 'deals',       Icon: SealPercentIcon,     label: 'Скидки' },
  // 13.12.2026: «Таймслоты» переехали вкладкой в «Остатки» (вместе с «Распределением») — галочка в «Доступах» осталась.
];
const NAV_CONFIG: { key: Page; Icon: any; label: string }[] = [
  // «Сборщики» — сеть агентов на ПК (ТЗ «Сеть агентов»): очередь, живой ход
  // выполнения, паузы площадок. 13.10.2026: раздел «ИИ-агенты» удалён по просьбе
  // клиента — статус ключа Claude и расход на нейросеть теперь внизу «Сборщиков».
  { key: 'collectors',  Icon: RobotIcon,           label: 'Сборщики' },
  { key: 'settings',    Icon: GearIcon,            label: 'Настройки' },
  // 19.10.2026: учётки сотрудников и их разделы — только владельцу (api/_lib/access.ts).
  { key: 'access',      Icon: UsersThreeIcon,      label: 'Доступы' },
];

const TITLES: Record<Page, string> = {
  dashboard: 'Дашборд',
  access: 'Доступы сотрудников',
  sklad: 'Склад',
  prices: 'Модуль «Цены»',
  reviews: 'Отзывы и вопросы',
  chats: 'Чаты с покупателями',
  rnp: 'Рука на пульсе (РНП)',
  actions: 'РНП действия · что и когда меняли в карточках',
  plan: 'План заказов',
  payroll: 'Зарплата · расчёт и согласование',
  fbo: 'Остатки',
  ads: 'Реклама',
  competitors: 'Конкуренты',
  cards: 'Ведение карточек',
  finance: 'Финансы · платёжный календарь',
  purchase: 'Закупки · что и когда заказать',
  deals: 'Скидки · поиск товаров со скидкой',
  collectors: 'Сборщики · агенты на ПК',
  settings: 'Настройки',
};

export function App() {
  const [logged, setLogged] = useState(false);
  // Ссылка из Telegram (напоминание о сравнениях WB) ведёт сразу в «Конкуренты»: e-avtovibe.ru/#competitors-wb
  // 08.11: e-avtovibe.ru/#prices-discounts — «Цены» → «Заявки на скидку» (из напоминания в чате Ozon).
  const [page, setPage] = useState<Page>(() => (typeof location === 'undefined' ? 'dashboard'
    : location.hash.startsWith('#competitors') ? 'competitors' : location.hash.startsWith('#prices') ? 'prices'
    : location.hash.startsWith('#finance') ? 'finance' : location.hash.startsWith('#fbo') ? 'fbo' : location.hash.startsWith('#purchase') ? 'purchase' : location.hash.startsWith('#deals') ? 'deals' : 'dashboard'));
  // Переход по ссылке внутри кабинета («Запланировать оплату» в «Закупках» → #finance?new=purchase…): «Финансы» сами читают адрес.
  useEffect(() => {
    const on = () => { if (location.hash.startsWith('#finance')) setPage('finance'); };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  // Кто вошёл и какие разделы ему открыты (роль + галочки владельца, см.
  // api/_lib/sklad/users.ts). Фулфилменту и закупщику — только «Склад»: сервер
  // закрывает им остальное сам, здесь только меню.
  const [me, setMe] = useState<{ name: string; role: Role; sections: string[] } | null>(null);
  // «Зарплата»: сервер говорит, привязан ли человек к роли (null — раздел не показываем).
  const [payAccess, setPayAccess] = useState<string | null>(null);
  const restricted = !!me && me.sections.every(s => s === 'sklad');
  // 13.12: галочка 'timeslots' больше не пункт меню, а вкладки «Остатков» — сама страницей не считается.
  const allowed = (k: Page) => (k as string) === 'timeslots' ? false : k === 'actions' ? !restricted : k === 'payroll' ? me?.role === 'owner' || !!payAccess : k === 'finance' ? me?.role === 'owner' || !!me?.sections.includes('finance') : k === 'access' || k === 'cards' || k === 'purchase' || k === 'deals' ? me?.role === 'owner'
    : !(SKLAD_ARCHIVED && k === 'sklad') && (!me || me.sections.includes(k));

  useEffect(() => {
    if (!logged) { setMe(null); setPayAccess(null); return; }
    const OWNER = { name: 'Владелец', role: 'owner' as Role, sections: [...NAV_TOP, ...NAV_AFTER_PROCUREMENT, ...NAV_CONFIG].map(n => n.key) };
    // Общая память настроек — вместе с ролью: страницы рисуются уже с серверным архивом и параметрами.
    const ui = loadUiState().finally(() => startUiStateSync());
    apiGet<{ user?: { name: string; role: Role; sections?: string[] } }>('/api/auth/check')
      .then(async r => {
        await ui;
        const u = r.data?.user;
        const m = u ? { name: u.name, role: u.role, sections: u.sections ?? OWNER.sections } : OWNER;
        setMe(m);
        if (!m.sections.every(s => s === 'sklad')) apiGet<{ access: string | null }>('/api/payroll/me').then(x => setPayAccess(x.data?.access ?? null)).catch(e => noteSwallowed('payroll', 'доступ к «Зарплате» не проверен', e));
        if (!m.sections.includes('dashboard')) setPage((m.sections.find(s => !(SKLAD_ARCHIVED && s === 'sklad')) as Page) ?? 'dashboard');
        // Как только вошли — греем ВСЕ данные фоном, чтобы вкладки открывались
        // мгновенно без ожидания «загрузка…» на каждой (просьба клиента 20.07).
        if (!m.sections.every(s => s === 'sklad')) prefetchAll();
      })
      .catch(e => { noteSwallowed('auth', 'роль не получена — считаем владельцем', e); setMe(OWNER); prefetchAll(); });
  }, [logged]);

  // Лист «Активность» в «Доступах»: когда человек на месте и в каком разделе.
  useActivityPing(logged && !!me, page);

  // Сессия истекла — возвращаем на экран входа. Раньше каждый запрос молча
  // получал 401, а интерфейс рисовал нули, будто бизнес встал (инцидент 11.08).
  useEffect(() => {
    setUnauthorizedHandler(() => setLogged(false));
  }, []);

  if (!logged) return <Login onLogin={() => setLogged(true)} />;
  if (!me) return null;

  // Страница вне открытых разделов (переход с Дашборда, старое состояние) — показываем первую доступную.
  const firstAllowed = (me.sections as Page[]).find(allowed);
  const view: Page | null = allowed(page) ? page : firstAllowed ?? null;

  // Переход из колокольчика/Дашборда: только на существующий раздел. Раньше
  // ссылки на удалённые «Закупки» и «ROI» молча уводили на первый доступный.
  const navTo = (k: string) => { if (k in TITLES) setPage(k as Page); };

  // Выбор пункта меню: переключаем страницу и закрываем мобильный drawer.
  const goTo = (k: Page) => { setPage(k); setMobileNavOpen(false); };

  const renderNavItem = (n: { key: Page; Icon: any; label: string }) => {
    const I = n.Icon;
    return (
      <div key={n.key} className={`nav-item ${view === n.key ? 'active' : ''}`} onClick={() => goTo(n.key)} title={n.label}>
        <I size={18} weight="bold" /> <span className="nav-label">{n.label}</span>
      </div>
    );
  };

  return (
    // .sa — стиль А на весь кабинет (22.10.2026): каркас и все разделы получают шрифт,
    // цвета и шкалу главной (блок «Стиль А — общий слой» в styles.css).
    <div className={`app sa ${!sidebarOpen ? 'sidebar-collapsed' : ''} ${mobileNavOpen ? 'mobile-nav-open' : ''}`}>
      <div className="mobile-nav-overlay" onClick={() => setMobileNavOpen(false)} />
      <aside className="sidebar">
        <div className="brand">
          <span>Avto Vibe</span>
          <button 
            className="sidebar-toggle" 
            title={sidebarOpen ? 'Скрыть меню' : 'Показать меню'}
            onClick={() => setSidebarOpen(o => !o)}
          >
            <CaretRightIcon size={16} weight="bold" style={{ transform: sidebarOpen ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.3s' }} />
          </button>
        </div>

        <div className="nav-section">Кабинет</div>
        {NAV_TOP.filter(n => allowed(n.key)).map(renderNavItem)}
        {NAV_AFTER_PROCUREMENT.filter(n => allowed(n.key)).map(renderNavItem)}
        {NAV_CONFIG.some(n => allowed(n.key)) && <div className="nav-section">Конфигурация</div>}
        {NAV_CONFIG.filter(n => allowed(n.key)).map(renderNavItem)}

        {/* 10.12: внизу меню — кнопка «Ассистент» (была плавающей справа внизу и закрывала кнопки календаря); надписи «ИП Алешко · WB · Ozon · MVP demo» убраны */}
        {!restricted && <div className="sidebar-ai"><AiChatBubble docked currentPage={view ? TITLES[view] : ''} /></div>}
      </aside>

      <main className="main">
        <div className="topbar">
          <button
            className="icon-btn mobile-burger"
            title="Меню"
            onClick={() => setMobileNavOpen(true)}
          >
            <ListIcon size={20} weight="bold" />
          </button>
          <h1>{view ? TITLES[view] : ''}</h1>
          <div className="topbar-meta">
            <span className="chip">
              {new Date().toLocaleString('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
            </span>
            {!restricted && <NotificationsBell onNav={navTo} />}
            <div className="profile-pill" title={`${me.name} · ${ROLE_LABEL[me.role]}`}>
              <div className="profile-avatar">{me.name.split(/s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase() || 'РА'}</div>
              <button className="btn btn-sm" onClick={async () => {
                // Из кабинета выходим в любом случае: даже если запрос не дошёл,
                // держать пользователя внутри хуже, чем оставить живую сессию на сервере.
                try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }); }
                catch (e) { noteSwallowed('auth', 'выход на сервере не выполнен', e); }
                setLogged(false);
              }}>Выйти</button>
            </div>
          </div>
        </div>
        <div className={`content ${view === 'rnp' || view === 'actions' || view === 'plan' || view === 'payroll' || view === 'finance' || view === 'purchase' ? 'content-wide' : view === 'prices' || view === 'ads' || view === 'competitors' || view === 'cards' || view === 'sklad' || view === 'fbo' ? 'content-prices' : ''}`}>
          <ErrorBoundary key={view ?? 'none'} name={view ? TITLES[view] : ''}>
          {view === 'dashboard' && <Dashboard onNav={navTo} can={k => allowed(k as Page)} />}
          {view === 'sklad' && <Sklad />}
          {view === 'prices' && <Prices />}
          {view === 'reviews' && <Reviews />}
          {view === 'chats' && <Chats />}
          {view === 'rnp' && <Rnp />}
          {view === 'actions' && <RnpActions />}
          {view === 'plan' && <Plan />}
          {view === 'payroll' && <Payroll />}
          {view === 'fbo' && <Ostatki canSupply={!me || me.role === 'owner' || me.sections.includes('timeslots')} />}
          {view === 'ads' && <Ads />}
          {view === 'competitors' && <Competitors />}
          {view === 'cards' && <Cards onOpenAds={() => setPage('ads')} onOpenCompetitors={() => setPage('competitors')} />}
          {view === 'finance' && <Finance />}
          {view === 'purchase' && <Purchase />}
          {view === 'deals' && <Deals />}
          {view === 'settings' && <Settings />}
          {view === 'collectors' && <AgentHosts />}
          {view === 'access' && <Access />}
          {view === null && <div className="card muted">Для вашей учётной записи сейчас нет доступных разделов.</div>}
          </ErrorBoundary>
        </div>
      </main>

    </div>
  );
}
