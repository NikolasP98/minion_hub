export {};
declare global {
  interface Window {
    __auditEvents: unknown[];
    __auditRequests?: { url: string; method: string }[];
    __fixture: {
      setOpen(value: boolean): void;
      authority(value: boolean): void;
      assistant(value: boolean): void;
      connected(value: boolean): void;
      call(value: boolean): void;
      lock(): void;
      unlock(): void;
    };
  }
}
