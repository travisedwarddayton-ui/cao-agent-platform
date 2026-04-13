// Email account registry for Cao Holdings
// Each account maps to a business line and persona

export interface EmailAccount {
  id: string;
  email: string;
  password: string;
  label: string;
  businessLine: string;
  entity: string;
  imap: {
    host: string;
    port: number;
    tls: boolean;
  };
  smtp: {
    host: string;
    port: number;
    tls: boolean;
  };
  active: boolean;
}

// IMAP/SMTP hosts are inferred from domain — override per account if needed
function gmailConfig() {
  return {
    imap: { host: 'imap.gmail.com', port: 993, tls: true },
    smtp: { host: 'smtp.gmail.com', port: 465, tls: true },
  };
}

function googleWorkspaceConfig() {
  return {
    imap: { host: 'imap.gmail.com', port: 993, tls: true },
    smtp: { host: 'smtp.gmail.com', port: 465, tls: true },
  };
}

export const EMAIL_ACCOUNTS: EmailAccount[] = [
  {
    id: 'personal',
    email: 'Cdevarona5@gmail.com',
    password: 'DaniellaIsBeautiful!!',  // corrected
    label: 'Personal',
    businessLine: 'Personal',
    entity: 'Carlos de Varona',
    ...gmailConfig(),
    active: true,
  },
  {
    id: 'duo-recovery',
    email: 'Carlos@duorecovery.com',
    password: 'Prime112!',
    label: 'Duo Recovery',
    businessLine: 'Wellness / Gym',
    entity: 'Duo Recovery',
    ...googleWorkspaceConfig(),
    active: true,
  },
  {
    id: 'rpm-miami',
    email: 'Carlos@rpmmiami.com',
    password: 'Ruz04181',
    label: 'RPM Miami',
    businessLine: 'Property Management',
    entity: 'RPM Miami',
    ...googleWorkspaceConfig(),
    active: true,
  },
  {
    id: 'winin-carlos',
    email: 'Cdevarona@wininpr.com',
    password: 'Winin1181',
    label: 'Winin (Carlos)',
    businessLine: 'Sportsbook',
    entity: 'Winin PR',
    ...googleWorkspaceConfig(),
    active: true,
  },
  {
    id: 'winin-accounting',
    email: 'Accounting@wininpr.com',
    password: 'Accounting1181!!!',
    label: 'Winin Accounting',
    businessLine: 'Sportsbook',
    entity: 'Winin PR',
    ...googleWorkspaceConfig(),
    active: true,
  },
  {
    id: 'cao-bakery',
    email: 'Carlos@caobakerycafe.com',    // fixed typo from Caorlos
    password: 'TheStadium2022*',
    label: 'Cao Bakery & Café',
    businessLine: 'Bakery',
    entity: 'Cao Bakery & Café',
    ...googleWorkspaceConfig(),
    active: true,
  },
  {
    id: 'cao-bakery-yvette',
    email: 'Yvette@caobakerycafe.com',
    password: 'venera33186',
    label: 'Cao Bakery (Yvette)',
    businessLine: 'Bakery',
    entity: 'Cao Bakery & Café',
    ...googleWorkspaceConfig(),
    active: true,
  },

  {
    id: 'winin-gsantana',
    email: 'gsantana@wininpr.com',
    password: 'TheStadium2022*',
    label: 'Winin (G. Santana)',
    businessLine: 'Sportsbook',
    entity: 'Winin PR',
    ...googleWorkspaceConfig(),
    active: true,
  },

  // RT Capitol — credentials pending
  {
    id: 'rt-capitol',
    email: '',
    password: '',
    label: 'RT Capitol',
    businessLine: 'Pending',
    entity: 'RT Capitol',
    ...googleWorkspaceConfig(),
    active: false,
  },
  // Sweat 440 — 3 manager emails, not yet in scope
  {
    id: 'sweat440',
    email: '',
    password: '',
    label: 'Sweat 440',
    businessLine: 'Wellness / Gym',
    entity: 'Sweat 440',
    ...googleWorkspaceConfig(),
    active: false,
  },
];

export const ACTIVE_ACCOUNTS = EMAIL_ACCOUNTS.filter(a => a.active && a.email);
