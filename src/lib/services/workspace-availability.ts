export type WorkspaceAvailability = Readonly<{ calendar: boolean; gmail: boolean }>;
export const workspaceOff: WorkspaceAvailability = { calendar: false, gmail: false };

export function effectiveWorkspace(
  settings: Readonly<{ GOOGLE_CALENDAR_ENABLED?: string; GOOGLE_GMAIL_ENABLED?: string }>,
  verifiedSupport: WorkspaceAvailability,
): WorkspaceAvailability {
  return {
    calendar: settings.GOOGLE_CALENDAR_ENABLED === 'true' && verifiedSupport.calendar,
    gmail: settings.GOOGLE_GMAIL_ENABLED === 'true' && verifiedSupport.gmail,
  };
}

/** Only these two dedicated arrays are managed Google data. Leave observations alone. */
export function gateWorkspaceFeed<C, E>(
  feed: { calendarItems?: C[]; emailItems?: E[] },
  availability: WorkspaceAvailability = workspaceOff,
) {
  return {
    calendarItems: availability.calendar ? (feed.calendarItems ?? []) : [],
    emailItems: availability.gmail ? (feed.emailItems ?? []) : [],
  };
}
