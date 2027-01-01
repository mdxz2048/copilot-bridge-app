export type ProfileId = "original" | "bridge";

export interface ProfileStatus {
  activeProfile: ProfileId;
  bridgeHome: string;
  originalState: "UNINITIALIZED" | "READY" | "CUSTOM";
  restartRequired: boolean;
  pendingProfile: ProfileId | null;
  unrestrictedBridgeAccess: boolean;
}

export interface ChatGptStatus {
  state: "NOT_INSTALLED" | "INSTALLED" | "INSTALLING" | "ERROR";
  message: string;
  packageFullName?: string;
  packageFamilyName?: string;
  version?: string;
  appId?: string;
  step?: "CHECKING" | "INSTALLING" | "DOWNLOADING" | "WAITING_FOR_STORE" | "VERIFYING";
  downloadAvailable?: boolean;
}

export interface Diagnostics {
  appVersion: string;
  bridge: BridgeStatus;
  chatGpt: ChatGptStatus;
  profile: ProfileStatus;
  settings: AppSettings;
}

export interface AuthStatus {
  state:
    | "idle"
    | "requesting_code"
    | "waiting_for_user"
    | "verifying"
    | "success"
    | "no_subscription"
    | "expired"
    | "network_error"
    | "cancelled";
  deviceCode?: string;
  verificationUrl?: string;
  message: string;
}

export interface BridgeStatus {
  state: "stopped" | "starting" | "ready" | "failed";
  message: string;
  endpoint: string;
}

export interface BridgeModel {
  id: string;
  availability?: "READY" | "SETUP_REQUIRED" | "UNAVAILABLE";
  statusMessage?: string;
  displayName?: string;
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  effectiveContextWindowPercent?: number;
  supportsVision?: boolean;
  supportsReasoningEffort: boolean;
  reasoningModes?: Array<"normal" | "thinking" | "auto">;
  defaultReasoningMode?: "normal" | "thinking" | "auto";
}

export type CloudAuthState =
  | "SIGNED_OUT"
  | "AUTHENTICATING"
  | "AUTHENTICATED"
  | "ACCOUNT_LOCKED"
  | "DEVICE_REVOKED"
  | "SUBSCRIPTION_REQUIRED"
  | "SUBSCRIPTION_EXPIRED"
  | "QUOTA_EXCEEDED"
  | "SERVER_UNREACHABLE";

export interface CloudServiceStatus {
  loginDeviceLimit?: { maxDevices: number; devices: Array<{id:string;deviceName:string;platform:string;lastSeenAt:string|null}> ;email:string };
  contractVersion: "2.3.0";
  authState: CloudAuthState;
  contractReady: boolean;
  account: string | null;
  plan: "Standard" | "Pro" | null;
  subscriptionStatus: string | null;
  validUntil: string | null;
  accountNeverExpires?:boolean;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  usage: string | null;
  usagePercent: number | null;
  usageRequests: number | null;
  usageTokens: number | null;
  usagePointsUsed: number | null;
  remainingPoints: number | null;
  balanceBreakdown?: {regularRmb:number;rewardRmb:number;rewardExpiresAt?:string|null;rewardExpiringRmb?:number}|null;
  billing?: {pointsPerRmb:number;currency:"CNY";balanceRmb:number;usedRmb:number;limitRmb:number|null;remainingRmb:number;accountRpm:number;deviceRpm:number;maxDevices:number}|null;
  currentDevice: string;
  currentDeviceId: string | null;
  devices: Array<{
    id: string;
    deviceId: string;
    name: string;
    platform: string;
    status: "ACTIVE" | "REVOKED" | "BLOCKED";
    activatedAt: string;
    lastSeenAt: string | null;
    current: boolean;
  }>;
  walletTransactions: Array<{
    id: string;
    type: string;
    points: number;
    balanceAfter: number;
    referenceType: string;
    referenceId: string;
    createdAt: string;
  }>;
  usageV2: {
    requests: number;
    pointsRated: number;
    pointsCharged: number;
    legacy: Record<string, unknown> | null;
  } | null;
  usageHistory: Array<{
    id: string;
    status: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    usageCredit: string;
    createdAt: string;
  }>;
  referral: {
    code: string;
    registered: number;
    rewarded: number;
    pointsEarned: number;
  } | null;
  referralRegistrationUrl: string | null;
  referralHistory: Array<{
    id: string;
    status: "REGISTERED" | "PENDING" | "QUALIFIED" | "REWARDED" | "REJECTED";
    registeredAt: string;
    qualifiedAt: string | null;
  }>;
  providers: Array<{
    id: string;
    code: string;
    name: string;
    ownership: "MANAGED";
    status: "ACTIVE" | "DISABLED";
    models: Array<{
      id: string;
      publicId: string;
      displayName: string;
      capabilities: {
        tools: boolean;
        vision: boolean;
        reasoning: boolean;
        streaming: boolean;
      };
    }>;
  }>;
  providerConnections: Array<{
    id: string;
    providerId: string;
    ownership: "BYOS";
    status: "ACTIVE" | "DISABLED";
    label: string;
    createdAt?: string;
    updatedAt?: string;
  }>;
  clientConfig: {
    announcements?:Array<{id:string;text:string;title?:string;content?:string;action:"INVITE"|"NONE"}>;
    inviteCampaign?:{id:string;referrerRmb:number;referredRmb:number;rewardDays:number;accountNeverExpires:boolean;rules:string}|null;
    minimumVersion: string;
    latestVersion: string;
    maintenance: boolean;
    features: { cloudGateway: boolean };
  } | null;
  latestRelease: {
    id: string;
    version: string;
    channel: string;
    platform: string;
    arch: string;
    downloadUrl: string;
    sha256: string;
    releaseNotes: string;
    published: boolean;
    createdAt: string;
  } | null;
  serviceConfigurationError: string | null;
  updateState: "CURRENT" | "AVAILABLE" | "REQUIRED" | "MAINTENANCE";
  lastError: {
    requestId?: string;
    code: string;
    message: string;
    action:
      | "SIGN_IN"
      | "REFRESH_TOKEN"
      | "MANAGE_DEVICE"
      | "RENEW_SUBSCRIPTION"
      | "ADD_POINTS"
      | "RECONNECT_PROVIDER"
      | "CHANGE_PROVIDER"
      | "RETRY"
      | "NONE";
    retryable: boolean;
  } | null;
  accountManagementAvailable: boolean;
  subscriptionManagementAvailable: boolean;
  serviceStatus:
    | "WAITING_FOR_CONTRACT"
    | "AVAILABLE"
    | "BALANCE_REQUIRED"
    | "UNREACHABLE"
    | "MAINTENANCE"
    | "UPDATE_REQUIRED";
  message: string;
}

export interface CloudUser {
  id: string;
  email: string;
  role: "USER" | "ADMIN";
  status: "ACTIVE" | "DISABLED" | "EXPIRED";
}

export interface CloudUsageSettlement {
  request: {
    id: string;
    responseId: string | null;
    status:
      | "CREATED"
      | "STARTED"
      | "COMPLETED"
      | "CLIENT_DISCONNECTED"
      | "PROVIDER_ERROR";
    billingPolicy: string;
    createdAt: string;
    completedAt: string | null;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    reasoningTokens: number;
    pointsRated: number;
    pointsCharged: number;
    billingStatus:
      | "SETTLED"
      | "SHADOW"
      | "UNPAID"
      | "NO_USAGE"
      | "METERING_ERROR"
      | "UNRATED";
    rateCardVersionId: string | null;
  } | null;
  wallet: {
    balance: number;
    unit: "AI_POINT";
  };
}

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export interface AppSettings {
  backendModel: string | null;
  reasoningEffort: ReasoningEffort | null;
  reasoningMode?: "normal" | "thinking" | "auto";
  autoLaunch: boolean;
  minimizeToTray: boolean;
  autoBridgeStart: boolean;
  backendMode: "LOCAL" | "REMOTE";
  providerConnectionId: string | null;
  theme: "system" | "light" | "dark";
  onboardingCompleted: boolean;
}

export interface ServiceSwitchResult {
  settings: AppSettings;
  bridge: BridgeStatus;
  models: BridgeModel[];
}

export type RemoteConnectionStatus = {
  ready: boolean;
  projects: {id: string; name: string; path: string; enabled: boolean}[];
  preview: boolean;
  restarting: boolean;
  retryNeeded: boolean;
  connectionIssue: string;
  projectsLoading: boolean;
  projectsError: boolean;
  webState: string;
  webReady: boolean;
  pair: {url: string; expiresAt: string} | null;
  requests: {id: string; comparison: string; browserName: string; createdAt: string; expiresAt: string}[];
  sessions: {id: string; browserName: string; expiresAt: string}[];
  error: string;
};

declare global {
  interface Window {
    copilotBridge: {
      composeSupportMail(issue?:{message:string;occurredAt:string;code?:string}):Promise<void>;
      listBills(page:number,kind:string):Promise<import('../electron/cloud/account-features').Bills>;
      listConsumption(range:string,deviceId?:string,page?:number):Promise<import('../electron/cloud/consumption').Consumption>;
      getConsumption(id:string):Promise<import('../electron/cloud/consumption').ConsumptionDetail>;
      listFeedback(page:number):Promise<import('../electron/cloud/account-features').FeedbackList>;
      submitFeedback(input:import('../electron/cloud/account-features').FeedbackInput):Promise<{feedback:import('../electron/cloud/account-features').FeedbackList['data'][number]}>;
      getRewardNotices():ReturnType<import('./components/RewardNoticeDialog').RewardClient['list']>;
      acknowledgeReward(id:string):Promise<unknown>;

      getPurchaseOptions():Promise<import('./purchase-types').PurchaseOptions>;
      createPurchaseTicket():Promise<import('./purchase-types').PurchaseTicket>;
      listPurchaseClaims(page:number,status:string):Promise<import('./purchase-types').PurchaseList>;
      getPurchaseTicketStatus(id:string):ReturnType<import('./purchase-types').PurchaseClient['status']>;
      getPurchaseNotices():ReturnType<import('./components/PurchaseNotice').PurchaseNoticeClient['list']>;
      acknowledgePurchaseNotice(id:string,attempt:number):Promise<unknown>;

      getInviteMessage(): Promise<{message:string;downloadUrl:string;referralUrl?:string}>;
      getStartupWarning?(): Promise<string|null>;
    getAppVersion(): Promise<string>;
      getUpdateStatus(): Promise<{ state: string; version?: string; downloaded?: number; total?: number; message?: string; releaseNotes?: string | null; publishedAt?: string | null }>;
      checkForUpdates(): Promise<void>;
      installUpdate(): Promise<void>;
      onUpdateStatus(handler: (status: { state: string; version?: string; downloaded?: number; total?: number; message?: string; releaseNotes?: string | null; publishedAt?: string | null }) => void): () => void;
      getProfileStatus(): Promise<ProfileStatus>;
      activateProfile(target: ProfileId): Promise<ProfileStatus>;
      acknowledgeRestart(): Promise<ProfileStatus>;
      prepareBridgeEnvironment(): Promise<void>;
      restartSystem(): Promise<void>;
      startCopilotLogin(): Promise<void>;
      cancelCopilotLogin(): Promise<void>;
      openCopilotVerification(url: string): Promise<void>;
      onCopilotLoginStatus(handler: (status: AuthStatus) => void): () => void;
      networkStatus(): Promise<{mode:'https'|'relay'|'direct'; latency:number|null;phase:'idle'|'starting'|'retry'|'ready';next:number;checked:number}>;
      getBridgeStatus(): Promise<BridgeStatus>;
      startBridge(): Promise<BridgeStatus>;
      restartBridge(): Promise<BridgeStatus>;
      getModels(): Promise<BridgeModel[]>;
      switchAiService(
        target: AppSettings["backendMode"],
      ): Promise<ServiceSwitchResult>;
      getCloudStatus(): Promise<CloudServiceStatus>;
      openCloudRegistration(): Promise<void>;
      loginCloud(credentials: {
        remember?: boolean;
        replaceDeviceId?: string;
        email: string;
        password: string;
      }): Promise<CloudServiceStatus>;
      listSavedLogins(): Promise<Array<{ email: string; lastUsedAt: number }>>;
      getSavedLogin(email: string): Promise<{ email: string; password: string } | null>;
      forgetSavedLogin(email: string): Promise<void>;
      onCredentialWarning(handler: (message: string) => void): () => void;
      logoutCloud(): Promise<CloudServiceStatus>;
      refreshCloud(): Promise<CloudServiceStatus>;
      manageCloudAccount(): Promise<void>;
      manageCloudSubscription(): Promise<void>;
      openCloudRelease(): Promise<void>;
      revokeCloudDevice(id: string): Promise<CloudServiceStatus>;
      renameCloudDevice(request: {
        id: string;
        deviceName: string;
      }): Promise<CloudServiceStatus>;
      applyReferral(code: string): Promise<CloudServiceStatus>;
      getCloudUsageSettlement(
        responseId: string,
      ): Promise<CloudUsageSettlement>;
      connectCloudProvider(request: {
        providerId: string;
        label: string;
        apiKey: string;
      }): Promise<{
        status: CloudServiceStatus;
        settings: AppSettings;
        bridge: BridgeStatus;
        models: BridgeModel[];
      }>;
      disconnectCloudProvider(id: string): Promise<CloudServiceStatus>;
      activateCloudProvider(id: string): Promise<ServiceSwitchResult>;
      onCloudStatus(handler: (status: CloudServiceStatus) => void): () => void;
      getSettings(): Promise<AppSettings>;
      updateSettings(settings: AppSettings): Promise<AppSettings>;
      onBridgeStatus(handler: (status: BridgeStatus) => void): () => void;
      onModels(handler: (models: BridgeModel[]) => void): () => void;
  onCatalogUpdated(handler: (value: { restartRequired: boolean; count: number }) => void): () => void;
      onProfileStatus(handler: (status: ProfileStatus) => void): () => void;
      getChatGptStatus(): Promise<ChatGptStatus>;
      installChatGpt(): Promise<void>;
      openChatGptDownload(): Promise<void>;
      cancelChatGptInstall(): Promise<void>;
      launchChatGpt(): Promise<void>;
      restartChatGpt(): Promise<ProfileStatus>;
      getDiagnostics(): Promise<Diagnostics>;
      iosBeta?: {
        nearby(): Promise<void>;
        status(): Promise<IosBetaStatus>;
        perform(input:{kind:string; id?:string; token?:string}): Promise<IosBetaStatus>;
      };
      remoteStatus(): Promise<RemoteConnectionStatus>;
      openRemoteConnection(renew?: boolean): Promise<void>;
      setRemoteProjectEnabled(id: string, enabled: boolean): Promise<void>;
      approveRemotePair(id: string, approved: boolean): Promise<void>;
      revokeRemoteBrowser(id?: string): Promise<void>;
      onChatGptStatus(handler: (status: ChatGptStatus) => void): () => void;
    };
  }
}

export {};

export interface IosBetaStatus {
  failure:string;
  finishedAt:number;
  busy:boolean;
  message:string;
  environment:string;
  detected?:{token:string;model:string;os:string;suffix:string};
  phones:Array<{id:string;model:string;suffix:string;os:string;connection?:string;state?:string;latestVersion?:string;wifiReady:boolean;awaitingInstall?:boolean;canAuto:boolean;auto:boolean;version?:string;expiresAt?:string}>;
}
