export type UserRole = 'OWNER' | 'REGULAR_CLIENT' | 'VIP_CLIENT';

export interface UserAccount {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  avatar?: string;
  freeTrialUsed: {
    androidApp: boolean;
    website: boolean;
  };
  createdAt: string;
}

export type PlatformType = 'ANDROID' | 'WEBSITE';

export type JobStatus = 
  | 'IDLE'
  | 'CONSULTATION'
  | 'SPEC_DRAFTED'
  | 'SPEC_APPROVED'
  | 'GENERATING_CODE'
  | 'BUILDING_APK'
  | 'BUILDING_AAB'
  | 'TESTING'
  | 'DEPLOYING_PREVIEW'
  | 'COMPLETED'
  | 'PAUSED'
  | 'FAILED';

export interface ConsultationQuestion {
  id: string;
  question: string;
  category: 'features' | 'design' | 'architecture' | 'monetization';
  options: string[];
  selectedOption?: string;
}

export interface ProjectSpec {
  appName: string;
  packageName: string;
  targetPlatform: PlatformType;
  minAndroidVersion: string; // e.g. "Android 5.0 (API 21)"
  targetAndroidVersion: string; // e.g. "Android 15 (API 35)"
  summary: string;
  features: string[];
  architecture: string;
  uiScreens: string[];
  dependencies: string[];
  securityNote: string;
  playProtectNote: string;
  playProtectNotice?: string;
  estimatedBuildMinutes: number;
}

export interface GeneratedFile {
  path: string;
  language: string;
  content: string;
  size: number;
}

export interface TestResultReport {
  passed: boolean;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  apkSizeMb: number;
  sha256: string;
  lintWarnings: number;
  lintErrors: number;
  robolectricTestsPassed: boolean;
  dexMethodCount: number;
  targetSdk: number;
  minSdk: number;
  playProtectNote: string;
  detailedLogs: string[];
}

export interface ProjectJob {
  id: string;
  projectId: string;
  userId: string;
  userRole: UserRole;
  status: JobStatus;
  progressPercent: number;
  currentStepMessage: string;
  estimatedSecondsRemaining: number;
  survivesDisconnection: boolean;
  checkpoints: {
    timestamp: string;
    step: string;
    savedState: string;
  }[];
  consultation: {
    completed: boolean;
    questions: ConsultationQuestion[];
  };
  spec?: ProjectSpec;
  files: GeneratedFile[];
  apkDownloadUrl?: string;
  aabDownloadUrl?: string;
  previewUrl?: string;
  testReport?: TestResultReport;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface ChatMessage {
  id: string;
  projectId: string;
  sender: 'USER' | 'BANJAR' | 'OWNER' | 'SYSTEM';
  text: string;
  timestamp: string;
  metadata?: {
    type?: 'CONSULTATION_CARD' | 'PRD_APPROVAL_CARD' | 'BUILD_PROGRESS' | 'DELIVERY_CARD' | 'QUOTE_CARD';
    data?: any;
  };
}

export interface Project {
  id: string;
  title: string;
  description: string;
  platform: PlatformType;
  ownerId: string;
  assignedToRole: UserRole;
  currentJobId?: string;
  quote?: {
    amountUsd: number;
    approved: boolean;
    featuresSummary: string;
  };
  versions: {
    versionCode: number;
    versionName: string;
    releaseDate: string;
    apkUrl?: string;
    aabUrl?: string;
    changes: string[];
  }[];
  createdAt: string;
  updatedAt: string;
}

export interface PlatformQuotas {
  gemini: {
    requestsToday: number;
    maxRequestsPerDay: number;
    rpmCurrent: number;
    rpmMax: number;
    tokensThisMinute: number;
    tokensMaxPerMinute: number;
  };
  githubActions: {
    minutesUsedThisMonth: number;
    maxFreeMinutes: number;
  };
  storage: {
    mbUsed: number;
    maxMb: number;
  };
}
