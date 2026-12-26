import { describe, expect, it } from 'vitest';
import { crossesClinicPrivacyBoundary, isClinicPrivatePath } from './privacy';

const url = (path: string) => new URL(path, 'https://test.invalid');
describe('clinic document privacy', () => {
  it('excludes localized clinic, case and print URLs', () => {
    expect(
      isClinicPrivatePath(url('/es/clinic/workflows?case=synthetic&view=print').pathname),
    ).toBe(true);
    expect(isClinicPrivatePath('/clinic/reception')).toBe(true);
    expect(isClinicPrivatePath('/clinic-other')).toBe(false);
  });
  it('forces a clean document in both directions while keeping case navigation private', () => {
    expect(crossesClinicPrivacyBoundary(url('/crm'), url('/clinic/workflows?case=synthetic'))).toBe(
      true,
    );
    expect(crossesClinicPrivacyBoundary(url('/clinic/workflows'), url('/crm'))).toBe(true);
    expect(crossesClinicPrivacyBoundary(url('/clinic/drafts'), url('/clinic/workflows'))).toBe(
      false,
    );
  });
});
