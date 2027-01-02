export type FinanceSettingsContribution = {
  id: 'susii';
  connection: {
    businessId: number | null;
    hasCredentials: boolean;
    enabled: boolean;
    lastSyncAt: Date | string | null;
    lastProbeStatus: string | null;
  } | null;
};
