export {};
declare global {
  interface Window {
    __deeperEvents: { kind: string; value?: string; prevented?: boolean; context?: boolean }[];
    __deeperRequests: { url: string; method: string; body: string }[];
    __deeperFixture: {
      open(value: boolean): void;
      nested(value: boolean): void;
      authority(value: boolean): void;
      assistant(value: boolean): void;
      snapshot(): { pins: unknown[]; saved: string | null; dryRun: unknown };
      flush(): void;
      labels: { blanks: string; pinAdd: string; comment: string; commentButton: string };
    };
  }
}
