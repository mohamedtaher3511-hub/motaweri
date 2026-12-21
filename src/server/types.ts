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
  | 'CODE_GENERATED'
  | 'BUILD_QUEUED'
  | 'BUILDING'
  | 'BUILDING_APK'
  | 'BUILDING_AAB'
  | 'TESTING'
  | 'DEPLOYING_PREVIEW'
  | 'COMPLETED'
  | 'PAUSED'
  | 'FAILED';

export type GenerationOrigin = 'gemini' | 'local' | 'fallback';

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
  minAndroidVersion: string;
  targetAndroidVersion: string;
  minSdkLevel?: number;
  targetSdkLevel?: number;
  summary: string;
  features: string[];
  architecture: string;
  uiScreens: string[];
  dependencies: string[];
  securityNote: string;
  playProtectNote: string;
  playProtectNotice?: string;
  estimatedBuildMinutes: number;
  generationOrigin?: GenerationOrigin;
  generationModel?: string;
}

export interface GeneratedFile {
  path: string;
  language: string;
  content: string;
  size: number;
  sha256: string;
  origin: GenerationOrigin;
}

export interface GenerationMetadata {
  provider: 'gemini' | 'local' | 'fallback' | 'none';
  model: string;
  origin: GenerationOrigin;
  fallbackUsed: boolean;
  fallbackReason?: string;
  rejectedPaths: string[];
  secretFindings: string[];
  generatedAt: string;
  fileCount: number;
  totalBytes: number;
  workspaceSha256: string;
}

export type ArtifactKind = 'SOURCE_ARCHIVE' | 'APK' | 'AAB' | 'WEBSITE_DIST' | 'BUILD_REPORT';

export interface ArtifactRecord {
  kind: ArtifactKind;
  fileName: string;
  storagePath: string;
  downloadUrl: string;
  sizeBytes: number;
  sizeMb: number;
  sha256: string;
  createdAt: string;
  verifiedBy: string;
  signed?: boolean;
  signingDetails?: string;
}

export interface TestCheckResult {
  name: string;
  category: 'security' | 'structure' | 'syntax' | 'build' | 'unit_test' | 'signing';
  passed: boolean;
  detail: string;
}

export interface TestResultReport {
  passed: boolean;
  buildExecuted: boolean;
  verificationMode: 'STATIC_SOURCE_CHECK' | 'LOCAL_REAL_BUILD' | 'WORKER_REAL_BUILD' | 'CI_REAL_BUILD';
  totalTests: number;
  passedTests: number;
  failedTests: number;
  apkSizeMb: number | null;
  sourceSizeMb: number;
  artifactSizeBytes: number;
  sha256: string;
  sha256Scope: 'SOURCE_ARCHIVE' | 'APK' | 'AAB' | 'WEBSITE_DIST' | 'WORKSPACE_FILES' | 'NONE';
  lintWarnings: number;
  lintErrors: number;
  robolectricTestsPassed: boolean | null;
  dexMethodCount: number | null;
  targetSdk: number | null;
  minSdk: number | null;
  apkSigned?: boolean | null;
  aabSigned?: boolean | null;
  signingDetails?: string;
  playProtectNote: string;
  checks: TestCheckResult[];
  detailedLogs: string[];
  executedAt: string;
}

export interface WorkerCapabilities {
  dockerAvailable: boolean;
  androidImageAvailable: boolean;
  websiteImageAvailable: boolean;
  supportedPlatforms: PlatformType[];
  hostOs?: string;
  hostArch?: string;
  note?: string;
}

export interface WorkerRecord {
  id: string;
  name: string;
  tokenHash: string;
  tokenPrefix: string;
  status: 'ONLINE' | 'OFFLINE' | 'UNAVAILABLE' | 'REVOKED';
  capabilities: WorkerCapabilities;
  activeJobId?: string;
  revoked: boolean;
  lastSeenAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicWorkerRecord {
  id: string;
  name: string;
  tokenPrefix: string;
  status: 'ONLINE' | 'OFFLINE' | 'UNAVAILABLE' | 'REVOKED';
  capabilities: WorkerCapabilities;
  activeJobId?: string;
  revoked: boolean;
  lastSeenAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BuildLease {
  workerId: string;
  workerName: string;
  leaseId: string;
  claimedAt: string;
  expiresAt: string;
  attempt: number;
}

export interface BuildLimitsConfig {
  maxArtifactSizeMb: number;
  leaseTimeoutSeconds: number;
  maxBuildAttempts: number;
  buildTimeoutSeconds: number;
  maxStorageMb: number;
}

export interface StorageBreakdown {
  workspacesBytes: number;
  artifactsBytes: number;
  stateFileBytes: number;
  totalBytes: number;
  totalMb: number;
  maxStorageMb: number;
  activeWorkspacesCount: number;
  verifiedArtifactsCount: number;
}

export interface BuildCapabilities {
  android: {
    javaAvailable: boolean;
    gradleAvailable: boolean;
    androidSdkAvailable: boolean;
    canBuildLocally: boolean;
  };
  website: {
    nodeAvailable: boolean;
    npmAvailable: boolean;
    bunAvailable: boolean;
    canBuildLocally: boolean;
  };
  ciDispatchConfigured: boolean;
  aiProvider: {
    provider: 'gemini' | 'local' | 'none';
    model: string;
    configured: boolean;
    isLocal: boolean;
  };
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
    answers?: Record<string, string>;
  };
  spec?: ProjectSpec;
  files: GeneratedFile[];
  generationMeta?: GenerationMetadata;
  artifacts?: ArtifactRecord[];
  sourceArchiveUrl?: string;
  apkDownloadUrl?: string;
  aabDownloadUrl?: string;
  websiteDistUrl?: string;
  buildReportUrl?: string;
  previewUrl?: string;
  testReport?: TestResultReport;
  buildAabRequested?: boolean;
  buildAttempts?: number;
  maxBuildAttempts?: number;
  lease?: BuildLease;
  workerLogs?: string[];
  processedCallbackIds?: string[];
  ciRunId?: string;
  ciRunUrl?: string;
  buildEnvironment?: string;
  retryCount?: number;
  completedAt?: string;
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
    type?:
      | 'CONSULTATION_CARD'
      | 'PRD_APPROVAL_CARD'
      | 'BUILD_PROGRESS'
      | 'SOURCE_READY_CARD'
      | 'DELIVERY_CARD'
      | 'FAILURE_CARD'
      | 'QUOTE_CARD';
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
    websiteDistUrl?: string;
    sourceArchiveUrl?: string;
    sha256?: string;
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
