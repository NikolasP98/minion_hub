<script lang="ts">
  import { untrack } from 'svelte';
  import { fetchJson } from '$lib/api/fetch-json';
  import { preferenceOwner } from '$lib/state/ui/scoped-preference.svelte';
  import { createOptimistic } from '$lib/utils/optimistic';
  import type { PageData as LoadedPageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import { goto, invalidate } from '$lib/navigation';
  import { page } from '$app/state';
  import * as m from '$lib/paraglide/messages';
  import {
    ArrowLeft,
    Trash2,
    Plus,
    X,
    MoreVertical,
    Pencil,
    Check,
    Sparkles,
    Search,
    ShoppingBag,
    CalendarClock,
    MessageCircle,
    Bookmark,
  } from 'lucide-svelte';
  import {
    PageHeader,
    Button,
    Select,
    Badge,
    Toggle,
    iconSizes,
    DateInput,
  } from '$lib/components/ui';
  import { PageBody, PageShell } from '$lib/components/ui/foundations';
  import { CRM_PII_FIELD_KEYS } from '$lib/pii';
  import { appLocale, formatDate, formatMoney } from '$lib/utils/format';
  import EditableGrid from '$lib/components/dashboard/EditableGrid.svelte';
  import { isAdmin } from '$lib/state/features/user.svelte';
  import MathFormula from '$lib/components/ui/MathFormula.svelte';
  import ScoreBadge from '$lib/components/crm/ScoreBadge.svelte';
  import StagePill from '$lib/components/crm/StagePill.svelte';
  import CrmFunnel from '$lib/components/crm/CrmFunnel.svelte';
  import { financeFloorStage } from '$lib/components/crm/crm-funnel';
  import ContactChat from '$lib/components/crm/ContactChat.svelte';
  import CrmSimilarWins from '$lib/components/crm/CrmSimilarWins.svelte';
  import CrmNextOffers from '$lib/components/crm/CrmNextOffers.svelte';
  import { moduleSlotRenderers } from '$lib/components/modules/module-slot-renderers';
  import { crmFacts } from '$lib/modules/crm/facts';
  import Connections from '$lib/components/crm/Connections.svelte';
  import ChannelBrandIcon from '$lib/components/channels/ChannelBrandIcon.svelte';
  import { AttachmentButton, AttachmentList } from '$lib/components/attachments';
  import TagChip from '$lib/components/tags/TagChip.svelte';
  import TagsField from '$lib/components/tags/TagsField.svelte';
  import OverviewCard, { type OverviewFact } from '$lib/records/OverviewCard.svelte';
  import {
    contactLabel,
    isRecencyNever,
    identityValue,
    relativeTime,
  } from '$lib/components/crm/crm-format';
  import { stageLabel } from '$lib/components/crm/crm-i18n';
  import {
    metaLabel,
    metaValue,
    metaDisplay,
    isEmailKey,
    metaEntries,
    isReservedMetaKey,
    pickStoredKeys,
  } from '$lib/components/crm/crm-meta';
  import { IdCard, Cake, Phone, Mail, MapPin, Stethoscope, Megaphone, User } from 'lucide-svelte';
  import { createBackNav } from '$lib/nav/back-nav.svelte';
  import { toastError, toastWarning } from '$lib/state/ui/toast.svelte';
  import { canAct, hasFeature } from '$lib/access/can.svelte';
  import { bookingHref } from '$lib/components/scheduling/kit/booking-href';
  import { floatingLayer } from '$lib/components/ui/floating-layer.svelte';
  import { watchMessageChanges } from '$lib/realtime/message-refresh';
  import { subscribeModulesChanged } from '$lib/realtime/org-events';

  type PageData = Granted<LoadedPageData['crm']>;
  const OffersRenderer = moduleSlotRenderers[crmFacts.slots[0]].offers;
  const stageOpt = createOptimistic<string>();
  const optOutOpt = createOptimistic<boolean>();
  let { data }: { data: PageData } = $props();
  const back = createBackNav('/crm/customers', m.crm_back_to_contacts);
  const c = $derived(data.contact);
  const score = $derived(data.score);
  const stats = $derived(data.stats as Record<string, unknown> | null);
  const contactTags = $derived(data.contactTags);
  const autoTags = $derived(data.autoTags ?? []);

  const fields = $derived((c.customFields ?? {}) as Record<string, unknown>);

  // ── Standard details ───────────────────────────────────────────────────────
  // A fixed set of core fields shown for EVERY customer (even when empty) so hub
  // users can spot and fill the gaps. Non-standard custom fields are listed
  // separately below, flagged as "Additional". `name` writes back to the display
  // name (header), `phone` to a `phone` identity (Identities list); the rest are
  // canonical custom_fields keys.
  type StdField = {
    id: string;
    label: () => string;
    icon: typeof User;
    kind: 'name' | 'phone' | 'cf' | 'dni' | 'dob';
    keys: string[];
  };
  const STD: StdField[] = [
    { id: 'name', label: m.crm_std_name, icon: User, kind: 'name', keys: [] },
    { id: 'dni', label: m.crm_std_dni, icon: IdCard, kind: 'dni', keys: ['dni'] },
    {
      id: 'phone',
      label: m.crm_std_phone,
      icon: Phone,
      kind: 'phone',
      keys: ['telefono', 'celular', 'movil', 'tel', 'phone'],
    },
    { id: 'email', label: m.crm_std_email, icon: Mail, kind: 'cf', keys: ['email', 'correo'] },
    {
      // Date of birth is the STORED fact; age is derived from it for display.
      // `edad`/`fecha_nacimiento` stay in `keys` so the stale imported values are
      // still treated as standard (kept out of "Additional") but never rendered.
      id: 'dob',
      label: m.crm_std_dob,
      icon: Cake,
      kind: 'dob',
      keys: ['edad', 'fecha_nacimiento'],
    },
    { id: 'sexo', label: m.crm_std_sex, icon: User, kind: 'cf', keys: ['sexo'] },
    { id: 'distrito', label: m.crm_std_district, icon: MapPin, kind: 'cf', keys: ['distrito'] },
    { id: 'motivo', label: m.crm_std_reason, icon: Stethoscope, kind: 'cf', keys: ['motivo'] },
    {
      id: 'referencia',
      label: m.crm_std_referral,
      icon: Megaphone,
      kind: 'cf',
      keys: ['referencia'],
    },
  ];
  const STD_ALIASES = new Set(STD.flatMap((f) => f.keys));

  // Display hint from the loader (the server is authoritative): without sensitive-field
  // access every masked field is read-only, so a save can never write a mask back.
  const canEditSensitive = $derived(data.canEditSensitiveFields !== false);
  const isMaskedKey = (key: string) => CRM_PII_FIELD_KEYS.has(key.trim().toLowerCase());
  const stdLocked = (f: StdField) =>
    !canEditSensitive &&
    (f.kind === 'phone' || f.kind === 'dni' || (f.kind === 'cf' && f.keys.some(isMaskedKey)));

  function cfValue(keys: string[]): string {
    for (const k of keys) {
      const v = fields[k];
      if (v != null && String(v).trim() !== '') return String(v);
    }
    return '';
  }
  function stdValue(f: StdField): string {
    if (f.kind === 'name') return c.displayName ?? '';
    // Identity fields come from the PARTY SPINE (parties.doc_number / parties.dob),
    // never custom_fields — those hold frozen import residue that drifts out of
    // sync (208 contacts read as dni_verified with a blank custom_fields.dni).
    if (f.kind === 'dni') return data.party?.docNumber ?? cfValue(f.keys);
    if (f.kind === 'dob') return data.party?.dob ?? '';
    if (f.kind === 'phone') {
      const wa = data.identities.find((i) => i.channel === 'whatsapp');
      if (wa) return identityValue(wa.externalId, wa.handle);
      const ph = data.identities.find((i) => i.channel === 'phone');
      if (ph) return ph.externalId;
      return cfValue(f.keys);
    }
    return cfValue(f.keys);
  }
  // Non-standard, user-facing custom fields → the "Additional" group.
  const additional = $derived(
    metaEntries(fields).filter(([k]) => !STD_ALIASES.has(k.toLowerCase()) && !isReservedMetaKey(k)),
  );

  let editingDetails = $state(false);
  let stdDraft = $state<Record<string, string>>({});
  let addDraft = $state<[string, string][]>([]);
  let newKey = $state('');
  let newVal = $state('');
  let guardianId = $state('');
  let guardianBusy = $state(false);
  // Adult contacts for the add-guardian picker, fetched on first use of the
  // picker (not with the page): CRM edit only, birth dates masked server-side.
  type GuardianCandidate = { id: string; displayName: string | null; dob: string | null };
  let guardianCandidates = $state<GuardianCandidate[]>([]);
  let candidatesFor = $state('');
  let candidatesLoading = $state(false);
  const loadedCandidates = $derived(candidatesFor === c.id ? guardianCandidates : []);

  async function loadGuardianCandidates() {
    const id = c.id;
    if (candidatesLoading || candidatesFor === id) return;
    candidatesLoading = true;
    try {
      const body = await fetchJson<{ candidates: GuardianCandidate[] }>(
        `/api/crm/contacts/${id}/guardians?candidates=1`,
      );
      if (c.id === id) {
        guardianCandidates = body.candidates;
        candidatesFor = id;
      }
    } catch {
      toastWarning(m.crm_guardian_candidates_error());
    } finally {
      candidatesLoading = false;
    }
  }
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  function displayDob(value: string): string {
    const date = new Date(`${value}T00:00:00`);
    const parts = new Intl.DateTimeFormat(appLocale(), {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).formatToParts(date);
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? '';
    return `${part('day')} ${part('month')} ${part('year')}`;
  }

  async function addGuardian() {
    if (!guardianId || guardianBusy) return;
    guardianBusy = true;
    try {
      const res = await fetch(`/api/crm/contacts/${c.id}/guardians`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ guardianContactId: guardianId }),
      });
      if (res.ok) {
        guardianId = '';
        await invalidate('crm:contact');
      } else toastWarning((await res.json().catch(() => null))?.message ?? m.crm_guardian_error());
    } catch {
      toastWarning(m.crm_guardian_error());
    } finally {
      guardianBusy = false;
    }
  }

  async function removeGuardian(guardianContactId: string) {
    if (guardianBusy) return;
    guardianBusy = true;
    try {
      const res = await fetch(`/api/crm/contacts/${c.id}/guardians`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ guardianContactId, action: 'remove' }),
      });
      if (res.ok) await invalidate('crm:contact');
      else toastWarning((await res.json().catch(() => null))?.message ?? m.crm_guardian_error());
    } catch {
      toastWarning(m.crm_guardian_error());
    } finally {
      guardianBusy = false;
    }
  }

  function startEditDetails() {
    const d: Record<string, string> = {};
    for (const f of STD) d[f.id] = stdValue(f);
    stdDraft = d;
    addDraft = additional.map(([k, v]) => [k, metaValue(v) === '—' ? '' : String(v)]);
    newKey = '';
    newVal = '';
    dniLookup = { state: 'idle' };
    editingDetails = true;
  }
  async function saveDetails() {
    // Rebuild custom_fields: preserve reserved + any current non-standard keys
    // we keep, write canonical standard keys, then the edited additional rows.
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) if (isReservedMetaKey(k)) next[k] = v;
    // standard cf fields → canonical key (clear stale aliases by simply not copying them)
    for (const f of STD) {
      if (f.kind === 'cf' && !stdLocked(f)) {
        const val = (stdDraft[f.id] ?? '').trim();
        if (val) next[f.keys[0]] = val;
      }
    }
    // dni / dob are not edited as custom fields: keep their stored keys (a contact with no
    // party holds its DNI only here, and the whole-namespace save would delete it).
    for (const f of STD)
      if (f.kind === 'dni' || f.kind === 'dob') Object.assign(next, pickStoredKeys(fields, f.keys));
    // phone mirrored into custom_fields too (canonical 'telefono')
    const phone = (stdDraft.phone ?? '').trim();
    if (phone && canEditSensitive) next['telefono'] = phone;
    // additional rows (non-standard)
    for (const [k, v] of addDraft) {
      const key = k.trim();
      if (key && !isReservedMetaKey(key) && !STD_ALIASES.has(key.toLowerCase())) {
        if (canEditSensitive || !isMaskedKey(key)) next[key] = v;
      }
    }
    if (
      newKey.trim() &&
      (canEditSensitive || !isMaskedKey(newKey)) &&
      !isReservedMetaKey(newKey.trim()) &&
      !STD_ALIASES.has(newKey.trim().toLowerCase())
    )
      next[newKey.trim()] = newVal;

    const body: Record<string, unknown> = {
      customFields: next,
      ...(canEditSensitive ? { phone } : {}),
      dob: (stdDraft.dob ?? '').trim() || null,
    };
    const name = (stdDraft.name ?? '').trim();
    if (name !== (c.displayName ?? '')) body.displayName = name || null;
    await patch(body);
    // A registry date of birth applied into the draft goes to the party spine
    // (parties.dob — age derives from it), which the contact PATCH never touches.
    const dob = (stdDraft.dob ?? '').trim();
    if (dob && dob !== (data.party?.dob ?? '') && c.partyId) {
      const res = await fetch(`/api/crm/parties/${c.partyId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dob }),
      });
      if (!res.ok) toastWarning(m.crm_dob_save_failed());
      else await invalidate('crm:contact');
    }
    editingDetails = false;
  }
  function removeAddRow(i: number) {
    addDraft = addDraft.filter((_, idx) => idx !== i);
  }

  // ── DNI registry lookup (offer to fill name/sex/age) ────────────────────────
  type DniHit = {
    found: true;
    name: string | null;
    sex: 'M' | 'F' | null;
    dob: string | null;
    age: number | null;
  };
  type DniLookup =
    | { state: 'idle' }
    | { state: 'loading' }
    | { state: 'hit'; hit: DniHit }
    | { state: 'miss' }
    | { state: 'error' };
  let dniLookup = $state<DniLookup>({ state: 'idle' });
  const dniValid = $derived(/^\d{8}$/.test((stdDraft.dni ?? '').trim()));

  async function lookupDni() {
    if (!dniValid) return;
    dniLookup = { state: 'loading' };
    try {
      const res = await fetch('/api/crm/dni-lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dni: stdDraft.dni.trim() }),
      });
      if (!res.ok) {
        dniLookup = { state: 'error' };
        return;
      }
      const data = (await res.json()) as {
        found: boolean;
        name?: string | null;
        sex?: 'M' | 'F' | null;
        dob?: string | null;
        age?: number | null;
      };
      dniLookup = data.found
        ? {
            state: 'hit',
            hit: {
              found: true,
              name: data.name ?? null,
              sex: data.sex ?? null,
              dob: data.dob ?? null,
              age: data.age ?? null,
            },
          }
        : { state: 'miss' };
    } catch {
      dniLookup = { state: 'error' };
    }
  }

  function sexLabel(sex: 'M' | 'F' | null): string {
    return sex === 'M' ? m.crm_sex_m() : sex === 'F' ? m.crm_sex_f() : '';
  }

  // Apply the registry match into the edit draft — the user reviews before saving.
  function applyDniHit(hit: DniHit) {
    if (hit.name) stdDraft.name = hit.name;
    if (hit.sex) stdDraft.sexo = sexLabel(hit.sex);
    // The registry's date of birth lands in the draft like the rest; Save
    // writes it to the party spine (the only writer besides the validation
    // tick — the field itself stays read-only by hand).
    if (hit.dob) stdDraft.dob = hit.dob;
    dniLookup = { state: 'idle' };
  }

  const STAGES = ['New', 'Engaged', 'Active', 'Dormant', 'Churned'];
  let noteBody = $state('');
  let busy = $state(false);
  let menuOpen = $state(false);

  const texSymbolic = '\\text{Score} = 0.5\\,R + 0.3\\,F + 0.2\\,M';
  const texValues = $derived(
    score
      ? `= 0.5(${score.r_score}) + 0.3(${score.f_score}) + 0.2(${score.m_score}) = ${score.score}`
      : '',
  );

  async function patch(body: Record<string, unknown>) {
    busy = true;
    try {
      const res = await fetch(`/api/crm/contacts/${c.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, expectedUpdatedAt: c.updatedAt }),
      });
      if (!res.ok && res.status !== 409) throw new Error(m.common_error());
      if (res.status === 409) toastWarning(m.shared_staleWrite());
      if (res.ok || res.status === 409) await invalidate('crm:contact');
      if (!res.ok) throw new Error(m.shared_staleWrite());
    } finally {
      busy = false;
    }
  }

  async function setStage(value: string | number) {
    const v = String(value);
    if (busy) return;
    const ok = await stageOpt.run(c.id, v, async () => {
      await patch({ lifecycleOverride: v === 'auto' ? null : v });
      return true;
    });
    if (!ok) toastError(m.common_error());
  }
  async function setOptOut(next: boolean) {
    const ok = await optOutOpt.run(c.id, next, async () => {
      const res = await fetch(`/api/crm/contacts/${c.id}/reminders-opt-out`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ optOut: next }),
      });
      // 403 first: the role cannot do this, which is not a generic failure.
      if (res.status === 403) {
        toastError(m.crm_no_auto_messages_forbidden());
        return false;
      }
      if (!res.ok) {
        toastError(m.common_error());
        return false;
      }
      await invalidate('crm:contact');
      return true;
    });
    return ok;
  }
  const optedOut = $derived(
    ['', 'false', '0'].includes(String(fields['_reminders_opt_out'] ?? '')) === false,
  );
  const origin = $derived(data.origin);
  const originText = $derived(
    origin
      ? [
          origin.source ?? m.crm_origin_direct(),
          origin.where,
          origin.at ? formatDate(origin.at, { dateStyle: 'medium' }) : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : null,
  );
  /** The picker reports the whole selection; diff it against what is applied
   *  and drive the contact's existing add/remove endpoints. */
  async function saveTags(ids: string[]) {
    const id = c.id;
    const owner = preferenceOwner();
    const have = new Set(contactTags.map((tag) => tag.id));
    const want = new Set(ids);
    const results = await Promise.allSettled([
      ...ids
        .filter((tagId) => !have.has(tagId))
        .map((tagId) =>
          fetchJson(`/api/crm/contacts/${id}/tags`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ tagId }),
          }),
        ),
      ...contactTags
        .filter((tag) => !want.has(tag.id))
        .map((tag) =>
          fetchJson(`/api/crm/contacts/${id}/tags?tagId=${encodeURIComponent(tag.id)}`, {
            method: 'DELETE',
          }),
        ),
    ]);
    if (preferenceOwner() !== owner || c.id !== id) return;
    await invalidate('crm:contact');
    if (results.some((result) => result.status === 'rejected'))
      toastError(m.data_table_save_failed());
  }
  async function addNote() {
    const body = noteBody.trim();
    if (!body) return;
    busy = true;
    try {
      const res = await fetch(`/api/crm/contacts/${c.id}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      if (res.ok) {
        noteBody = '';
        await invalidate('crm:contact');
      }
    } finally {
      busy = false;
    }
  }
  async function forget() {
    if (!confirm(m.crm_forget_confirm())) return;
    const res = await fetch(`/api/crm/contacts/${c.id}?hard=true`, { method: 'DELETE' });
    if (res.ok) await goto('/crm/customers');
  }

  // ── Journey map (milestones) ─────────────────────────────────────────────
  type Milestone = {
    id: string;
    type: string;
    label: string;
    at: string | null;
    detail?: string | null;
  };
  const canAnalyzeJourney = $derived(data.journeyAccess.canAnalyze && hasFeature('ai'));
  const journeyScope = $derived(
    JSON.stringify([
      preferenceOwner(),
      c.id,
      c.ownerId,
      data.instagramRevision,
      canAnalyzeJourney,
      data.journeyAccess.canViewFinance,
      data.journeyAccess.ownerScope,
      data.canEditSensitiveFields,
    ]),
  );
  const canAnalyzeFunnel = $derived(
    data.canAnalyzeFunnel &&
      (page.data.instagramState == null ||
        (page.data.instagramState.enabled &&
          page.data.instagramState.revision === String(data.instagramRevision))),
  );
  const funnelScope = $derived(
    JSON.stringify([
      preferenceOwner(),
      c.id,
      c.ownerId,
      data.journeyAccess.ownerScope,
      data.instagramRevision,
      canAnalyzeFunnel,
    ]),
  );
  let journeyPreview = $state.raw<{ scope: string; milestones: Milestone[] }>();
  const journey = $derived(
    (journeyPreview?.scope === journeyScope ? journeyPreview.milestones : data.journey) ?? [],
  );
  let journeyRequest = $state.raw<AbortController>();
  const analyzingJourney = $derived(journeyRequest !== undefined);
  $effect.pre(() => {
    // A refresh at the same scope keeps the preview. An observed scope change clears it permanently.
    void journeyScope;
    journeyPreview = undefined;
    return () => {
      untrack(() => journeyRequest?.abort());
      journeyRequest = undefined;
    };
  });

  async function analyzeJourney() {
    if (analyzingJourney || !canAnalyzeJourney) return;
    const scope = journeyScope;
    const request = new AbortController();
    journeyRequest = request;
    try {
      const res = await fetch(`/api/crm/contacts/${c.id}/journey/analyze`, {
        method: 'POST',
        signal: request.signal,
      });
      if (!res.ok || request.signal.aborted || scope !== journeyScope) return;
      const result: { preview?: boolean; milestones: Milestone[] } = await res.json();
      if (request.signal.aborted || scope !== journeyScope) return;
      if (result.preview) journeyPreview = { scope, milestones: result.milestones };
      else await invalidate('crm:contact');
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      if (journeyRequest === request) journeyRequest = undefined;
    }
  }
  // ── Notes + channel messages (from the contact timeline) ──────────────────
  type TRow = {
    kind?: string;
    channel?: string | null;
    body?: string | null;
    occurred_at?: string;
    client_id?: string | null;
  };
  const timeline = $derived((data.timeline ?? []) as TRow[]);
  const notes = $derived(
    timeline.filter((r) => r.kind === 'note' && (r.body ?? '').trim().length > 0),
  ); // newest-first
  // One tab per LINKED IDENTITY (channels never combine); no "All".
  let channelTab = $state('');
  $effect(() => {
    if (!channelTab && data.identities.length) channelTab = data.identities[0].channel;
  });
  const channelMsgs = $derived(
    timeline.filter((r) => r.kind === 'message' && r.channel === channelTab),
  );

  // Spec 163: a committed module switch hides POS-owned content at once.
  // Only a load that started after the latest hint may show it again, so an
  // older in-flight load cannot restore it. The hint is never authorization.
  let offersFenced = $state(false);
  let hintGeneration = 0;
  async function refreshContact() {
    const generation = hintGeneration;
    await invalidate('crm:contact');
    if (generation === hintGeneration) offersFenced = false;
  }

  // The signal has no record identity. The existing authorized load does all
  // record selection and supplies the rendered timeline.
  // Primitive keys: a new page load with the same org and profile must not
  // re-run the subscription (that would lift the fence on a pre-hint load).
  const realtimeOrgId = $derived(page.data.activeOrgId);
  const realtimeProfileId = $derived(page.data.user?.supabaseId);
  $effect(() => {
    const orgId = realtimeOrgId;
    if (!orgId) return;
    const profileId = realtimeProfileId;
    hintGeneration++;
    offersFenced = false;
    const watcher = watchMessageChanges({
      orgId,
      profileId,
      fallbackMs: 12_000,
      refresh: refreshContact,
    });
    const stopModules = profileId
      ? subscribeModulesChanged(orgId, profileId, () => {
          hintGeneration++;
          offersFenced = true;
          // A failed refresh keeps the card hidden; focus or reconnect retries.
          refreshContact().catch(() => {});
        })
      : undefined;
    return () => {
      watcher.stop();
      stopModules?.();
    };
  });

  // ── Left-column layout (EditableGrid; one shared layout for the detail page) ─
  // Default widths exploit the wider (2:1) left column: details spans full,
  // the rest default to half (2 subcolumns). Users can re-layout per-card.
  // Personal orgs de-emphasize the sales funnel (WP2): no funnel card, and the
  // finance card is the cashflow bridge (fin_transactions) instead.
  const isPersonal = $derived(page.data.activeOrgKind === 'personal');
  const showOffers = $derived(data.canShowOffers && !offersFenced);
  let contactTitle = $state<HTMLHeadingElement>();
  $effect.pre(() => {
    if (showOffers || !contactTitle) return;
    const focusedCell = document.activeElement?.closest('[data-grid-id="offers"]');
    if (focusedCell && contactTitle.closest('.crm-contact-surface')?.contains(focusedCell)) {
      contactTitle.focus();
    }
  });

  const gridItems = $derived(
    [
      { id: 'details', w: 4, h: 4 },
      { id: 'guardians', w: 4, h: 2 },
      data.connections?.length ? { id: 'connections', w: 2, h: 2 } : null,
      { id: 'score', w: 2, h: 2 },
      { id: 'lifecycle', w: 2, h: 2 },
      isPersonal ? null : { id: 'funnel', w: 2, h: 3 },
      { id: 'identities', w: 2, h: 1 },
      isPersonal && data.cashflow ? { id: 'cashflow', w: 2, h: 2 } : null,
      data.finance ? { id: 'financials', w: 2, h: 2 } : null,
      // Spec 043: similar wins come from the AI win index; no empty cell without `ai`.
      data.finance && hasFeature('ai') ? { id: 'wins', w: 2, h: 2 } : null,
      showOffers ? { id: 'offers', w: 2, h: 2 } : null,
      { id: 'bookings', w: 2, h: 2 },
      { id: 'attachments', w: 2, h: 2 },
    ].filter((x): x is { id: string; w: number; h: number } => x !== null),
  );

  /** Local day key (matches `fmt`'s local-time display) for the
   *  `/scheduling/calendar?date=` deep link. */
  function dayKey(d: Date | string): string {
    const dt = typeof d === 'string' ? new Date(d) : d;
    const y = dt.getFullYear();
    const mo = String(dt.getMonth() + 1).padStart(2, '0');
    const da = String(dt.getDate()).padStart(2, '0');
    return `${y}-${mo}-${da}`;
  }

  function fmtBooking(d: Date | string): string {
    const dt = typeof d === 'string' ? new Date(d) : d;
    return dt.toLocaleString(appLocale(), { dateStyle: 'medium', timeStyle: 'short' });
  }

  // Mirrors BookingsView.svelte's STATUS_LABEL map (kept local — this page
  // doesn't need the rest of that component).
  const BOOKING_STATUS_LABEL: Record<string, () => string> = {
    accepted: () => m.sched_status_accepted(),
    pending: () => m.sched_status_pending(),
    cancelled: () => m.sched_status_cancelled(),
    rejected: () => m.sched_status_rejected(),
    completed: () => m.sched_status_completed(),
    no_show: () => m.sched_status_no_show(),
  };

  let attachmentsRefreshKey = $state(0);
</script>

<svelte:head><title>{contactLabel(c.displayName)} — {m.crm_title()}</title></svelte:head>

<!-- Panel-dismissal contract: outside-pointerdown + Escape (the old fixed
     backdrop painted ABOVE the menu — items were unclickable). -->
<svelte:document
  onpointerdown={(e) => {
    if (menuOpen && !(e.target as Element).closest('[data-crm-kebab]')) menuOpen = false;
  }}
  onkeydown={(e) => {
    if (e.key === 'Escape') menuOpen = false;
  }}
/>

{#snippet detailsMenu()}
  <div class="menu-wrap" data-crm-kebab>
    <Button
      variant="ghost"
      size="sm"
      class="kebab kebab-sm"
      onclick={() => (menuOpen = !menuOpen)}
      aria-label={m.crm_actions()}
      disabled={busy}
    >
      <MoreVertical size={iconSizes.sm} />
    </Button>
    {#if menuOpen}
      <div use:floatingLayer class="menu">
        <Button
          variant="ghost"
          size="sm"
          class="mi"
          disabled={!canAct('crm', 'edit')}
          title={canAct('crm', 'edit') ? undefined : m.no_permission()}
          onclick={() => {
            if (!canAct('crm', 'edit')) return;
            menuOpen = false;
            startEditDetails();
          }}><Pencil size={iconSizes.sm} /> {m.crm_edit_properties()}</Button
        >
        {#if canAct('crm', 'delete')}
          <div class="msep"></div>
          <Button
            variant="ghost"
            size="sm"
            class="mi danger"
            onclick={() => {
              menuOpen = false;
              forget();
            }}><Trash2 size={iconSizes.sm} /> {m.crm_forget()}</Button
          >
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

{#snippet dobFact()}
  {@const v = stdValue(STD.find((f) => f.kind === 'dob')!)}
  {#if v}
    <!-- Date of birth is stored; the age beside it is DERIVED server-side from
         parties.dob, so it can never go stale like the old custom field
         `edad` (a number frozen at import time). -->
    {displayDob(v)}<span class="age-chip">{m.crm_age_years({ n: data.party?.age ?? 0 })}</span>
  {:else}
    {m.crm_field_empty()}
  {/if}
{/snippet}

{#snippet detailsCard()}
  {#if editingDetails}
    <section class="card">
      <header class="card-h">
        <span>{m.crm_details()}</span>
      </header>
      <div class="meta-edit">
        {#each STD as f (f.id)}
          {@const Icon = f.icon}
          <div class="std-edit-row">
            <span class="std-ic"><Icon size={iconSizes.sm} /></span>
            <label class="std-edit-label" for={`std-${f.id}`}>{f.label()}</label>
            {#if f.id === 'dni'}
              <div class="dni-input">
                <input
                  id={`std-${f.id}`}
                  class="meta-val"
                  bind:value={stdDraft[f.id]}
                  oninput={() => (dniLookup = { state: 'idle' })}
                  placeholder={m.crm_field_empty()}
                  inputmode="numeric"
                  readonly={stdLocked(f)}
                />
                <Button
                  variant="outline"
                  size="sm"
                  onclick={lookupDni}
                  disabled={!dniValid || dniLookup.state === 'loading' || stdLocked(f)}
                  loading={dniLookup.state === 'loading'}
                  title={m.crm_dni_lookup_hint()}
                >
                  <Search size={iconSizes.sm} />
                  {dniLookup.state === 'loading' ? m.crm_dni_checking() : m.crm_dni_lookup()}
                </Button>
              </div>
            {:else if f.kind === 'dob'}
              <div class="dob-edit">
                <DateInput
                  ariaLabel={f.label()}
                  presentation="bare"
                  id={`std-${f.id}`}
                  class="meta-val"
                  max={today}
                  bind:value={stdDraft[f.id]}
                />
                {#if stdDraft[f.id]}<span class="t-caption">{displayDob(stdDraft[f.id])}</span>{/if}
              </div>
            {:else}
              <input
                id={`std-${f.id}`}
                class="meta-val"
                bind:value={stdDraft[f.id]}
                placeholder={m.crm_field_empty()}
                readonly={stdLocked(f)}
                aria-describedby={stdLocked(f) ? `std-${f.id}-ro` : undefined}
              />
              {#if stdLocked(f)}
                <span class="t-caption" id={`std-${f.id}-ro`}
                  >{m.crm_sensitive_fields_read_only()}</span
                >
              {/if}
            {/if}
          </div>
          {#if f.id === 'dni' && dniLookup.state !== 'idle' && dniLookup.state !== 'loading'}
            <div class="dni-result">
              {#if dniLookup.state === 'hit'}
                {@const hit = dniLookup.hit}
                <div class="dni-hit-info">
                  <span class="dni-hit-title">{m.crm_dni_found()}</span>
                  <span class="dni-hit-fields">
                    {[
                      hit.name,
                      sexLabel(hit.sex),
                      hit.age != null ? m.crm_dni_age({ n: hit.age }) : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
                <Button variant="primary" size="sm" onclick={() => applyDniHit(hit)}>
                  <Check size={iconSizes.sm} />
                  {m.crm_dni_apply()}
                </Button>
              {:else if dniLookup.state === 'miss'}
                <span class="dni-msg">{m.crm_dni_not_found()}</span>
              {:else if dniLookup.state === 'error'}
                <span class="dni-msg dni-msg-err">{m.crm_dni_error()}</span>
              {/if}
            </div>
          {/if}
        {/each}
        <div class="add-sep">{m.crm_details_additional()}</div>
        {#each addDraft as row, i (i)}
          {@const locked = !canEditSensitive && isMaskedKey(row[0])}
          <div class="meta-row">
            <input
              class="meta-key"
              bind:value={row[0]}
              placeholder={m.crm_meta_key()}
              readonly={locked}
            />
            <input
              class="meta-val"
              bind:value={row[1]}
              placeholder={m.crm_meta_value()}
              readonly={locked}
              title={locked ? m.crm_sensitive_fields_read_only() : undefined}
            />
            {#if locked}
              <span class="t-caption">{m.crm_sensitive_fields_read_only()}</span>
            {/if}
            <Button
              variant="ghost"
              size="sm"
              class="icon-btn"
              aria-label={m.crm_delete()}
              onclick={() => removeAddRow(i)}><X size={iconSizes.sm} /></Button
            >
          </div>
        {/each}
        <div class="meta-row new">
          <input class="meta-key" bind:value={newKey} placeholder={m.crm_meta_new_key()} />
          {#if !canEditSensitive && isMaskedKey(newKey)}
            <span class="t-caption">{m.crm_sensitive_fields_read_only()}</span>
          {/if}
          <input class="meta-val" bind:value={newVal} placeholder={m.crm_meta_value()} />
          <span class="icon-btn ghost"><Plus size={iconSizes.sm} /></span>
        </div>
        <div class="meta-actions">
          <Button variant="primary" size="sm" onclick={saveDetails} disabled={busy} loading={busy}
            ><Check size={iconSizes.sm} /> {m.crm_save()}</Button
          >
          <Button variant="ghost" size="sm" onclick={() => (editingDetails = false)}
            >{m.crm_cancel()}</Button
          >
        </div>
      </div>
    </section>
  {:else}
    <OverviewCard
      tableId="crm.customers"
      title={m.crm_details()}
      recordId={c.id}
      customProperties={data.customProperties}
      invalidateKey="crm:contact"
      headerExtra={detailsMenu}
      facts={[
        ...STD.map((f) =>
          f.kind === 'dob'
            ? { key: `std:${f.id}`, label: f.label(), render: dobFact }
            : { key: `std:${f.id}`, label: f.label(), value: stdValue(f) || m.crm_field_empty() },
        ),
        // TODO(handoff): additional custom fields lose their mailto link
        // inside Overview (plain text) — the read-mode `<ul class="meta">`
        // this replaced rendered an email as a clickable `mailto:` anchor.
        // `OverviewFact.render` only takes a zero-arg `Snippet`, so a
        // per-row link needs either a parameterized snippet or
        // `createRawSnippet` (with escaping) per entry — deferred as a minor
        // affordance loss. See proposals/2026-09-28-hub-table-open-modes-followups.md.
        ...additional.map(([k, v]) => ({
          key: `add:${k}`,
          label: metaLabel(k),
          value: isEmailKey(k) ? metaValue(v) : metaDisplay(k, v),
        })),
      ] as OverviewFact[]}
    />
  {/if}
{/snippet}

{#snippet guardiansCard()}
  <section id="guardians" class="card">
    <header class="card-h"><span>{m.crm_guardians()}</span></header>
    <ul class="ids">
      {#each data.guardians as guardian (guardian.id)}
        <li>
          <a class="ext link" href={`/crm/${guardian.id}`}
            >{guardian.displayName ?? m.party_picker_unnamed()}</a
          >
          <Button
            variant="ghost"
            size="sm"
            onclick={() => removeGuardian(guardian.id)}
            disabled={!canAct('crm', 'edit') || guardianBusy}
            loading={guardianBusy}
            aria-label={m.crm_guardian_remove()}><X size={iconSizes.xs} /></Button
          >
        </li>
      {:else}<li class="t-caption">{m.crm_guardians_empty()}</li>{/each}
    </ul>
    {#if canAct('crm', 'edit')}
      <div class="guardian-add">
        <Select
          ariaLabel={m.crm_guardian_choose()}
          bind:value={guardianId}
          onfocus={loadGuardianCandidates}
          onpointerenter={loadGuardianCandidates}
        >
          <option value="">{m.crm_guardian_choose()}</option>
          {#if candidatesLoading}<option value="" disabled>{m.common_loading()}</option>{/if}
          {#each loadedCandidates.filter((candidate) => !data.guardians.some((g) => g.id === candidate.id)) as candidate (candidate.id)}
            <option value={candidate.id}
              >{candidate.displayName ?? m.party_picker_unnamed()}{candidate.dob
                ? ` · ${displayDob(candidate.dob)}`
                : ''}</option
            >
          {/each}
        </Select>
        <Button
          variant="outline"
          size="sm"
          onclick={addGuardian}
          disabled={!guardianId || guardianBusy}
          loading={guardianBusy}><Plus size={iconSizes.xs} />{m.crm_guardian_add()}</Button
        >
      </div>
    {/if}
  </section>
{/snippet}

{#snippet leftCell(idv: string)}
  {#if idv === 'connections'}
    {#if data.connections?.length}<Connections groups={data.connections} />{/if}
  {:else if idv === 'score'}
    <section class="card">
      <header class="card-h">
        <span>{m.crm_engagement_score()}</span>
        {#if score}
          <div class="score-hover">
            <ScoreBadge score={score.score} r={score.r_score} f={score.f_score} m={score.m_score} />
            <div class="formula-pop" role="tooltip" aria-label={m.crm_engagement_score()}>
              <div class="formula"><MathFormula tex={texSymbolic} /></div>
              <div class="formula sub"><MathFormula tex={texValues} /></div>
            </div>
          </div>
        {/if}
      </header>
      {#if score}
        <dl class="kv">
          <div>
            <dt>{m.crm_recency()}</dt>
            <dd>
              {isRecencyNever(score.last_days)
                ? m.crm_recency_never()
                : m.crm_recency_value({ days: score.last_days })}
            </dd>
          </div>
          <div>
            <dt>{m.crm_frequency()}</dt>
            <dd>{m.crm_inbound_value({ count: score.inbound_msgs })}</dd>
          </div>
          <div>
            <dt>{m.crm_reciprocity()}</dt>
            <dd>{Math.round(score.reciprocity * 100)}%</dd>
          </div>
          <div>
            <dt>{m.crm_channels()}</dt>
            <dd>{score.channels_used}</dd>
          </div>
        </dl>
      {:else}
        <p class="t-caption">{m.crm_no_score()}</p>
      {/if}
    </section>
  {:else if idv === 'lifecycle'}
    <section class="card">
      <header class="card-h">
        <span>{m.crm_lifecycle()}</span>{#if score}<StagePill
            stage={score.stage}
            overridden={!!c.lifecycleOverride}
          />{/if}
      </header>
      <label class="field">
        <span class="t-caption">{m.crm_stage_label()}</span>
        <Select
          ariaLabel={m.crm_stage_label()}
          value={stageOpt.get(c.id, c.lifecycleOverride ?? 'auto')}
          onchange={setStage}
          disabled={busy}
          class="h-[var(--control-height-md)] px-2 text-sm rounded-[var(--radius-md)] bg-bg3 border border-[var(--hairline)]"
        >
          <option value="auto">{m.crm_stage_auto()}</option>
          {#each STAGES as s (s)}<option value={s}>{stageLabel(s)}</option>{/each}
        </Select>
      </label>
      <div class="tags">
        <!-- TODO(handoff): spec 2026-09-28 Bundle F asks for tags LAST inside
             the Overview card wherever the entity has tags; this contact's
             tags stay in their own pre-existing grid cell (auto-tag chips +
             funnel scoring integration) rather than being folded into the
             new `detailsCard()` OverviewCard — moving them risked breaking
             that integration for no clear benefit and the two live in
             different EditableGrid cells today. Revisit if the owner wants
             them unified. See proposals/2026-09-28-hub-table-open-modes-followups.md.

             Same picker as events / stock / catalog: search-or-create, rename,
             recolour and delete from one popover (crm scope only). Rule-based
             tags (auto / ai) are not options: they apply themselves from the
             score and show below as dashed chips. -->
        <TagsField
          scope="crm"
          allTags={data.allTags.filter((t) => t.kind === 'manual')}
          value={contactTags.map((t) => t.id)}
          scopeKey={c.id}
          onchange={saveTags}
          disabled={!canAct('crm', 'edit')}
        />
        {#each autoTags as t (t.id)}
          <TagChip name={t.name} color={t.color} dashed title={m.crm_auto_badge()}>
            {#snippet children()}<Sparkles size={iconSizes.xs} />{/snippet}
          </TagChip>
        {/each}
      </div>
      {#if originText}<p class="t-caption origin">{m.crm_origin({ origin: originText })}</p>{/if}
      <div class="optout">
        <Toggle
          label={m.crm_no_auto_messages()}
          description={m.crm_no_auto_messages_hint()}
          checked={optOutOpt.get(c.id, optedOut)}
          pending={optOutOpt.isPending(c.id)}
          disabled={!canAct('crm', 'edit')}
          onchange={setOptOut}
        />
      </div>
    </section>
  {:else if idv === 'funnel'}
    <CrmFunnel
      contactId={c.id}
      customFields={fields}
      inbound={score?.inbound_msgs ?? 0}
      {canAnalyzeFunnel}
      analysisScope={funnelScope}
      financeFloor={financeFloorStage(data.finance)}
    />
  {:else if idv === 'details'}
    {@render detailsCard()}
  {:else if idv === 'guardians'}
    {@render guardiansCard()}
  {:else if idv === 'identities'}
    <section class="card">
      <header class="card-h"><span>{m.crm_identities()}</span></header>
      <ul class="ids">
        {#each data.identities as id (id.id)}
          <li>
            <span class="chan"
              ><ChannelBrandIcon channel={id.channel} size={iconSizes.sm} />{id.channel}</span
            >
            <span class="ext">{identityValue(id.externalId, id.handle)}</span>
          </li>
        {:else}
          <li class="t-caption">{m.crm_no_identities()}</li>
        {/each}
      </ul>
    </section>
  {:else if idv === 'cashflow'}
    <section class="card">
      <header class="card-h"><span>{m.crm_cashflow_title()}</span></header>
      {#if data.cashflow && data.cashflow.transactions > 0}
        <dl class="kv">
          <div>
            <dt>{m.crm_cashflow_in()}</dt>
            <dd>{formatMoney(data.cashflow.inflow)}</dd>
          </div>
          <div>
            <dt>{m.crm_cashflow_out()}</dt>
            <dd>{formatMoney(data.cashflow.outflow)}</dd>
          </div>
          <div>
            <dt>{m.crm_cashflow_net()}</dt>
            <dd>{formatMoney(data.cashflow.net)}</dd>
          </div>
          <div>
            <dt>{m.crm_cashflow_last()}</dt>
            <dd>
              {data.cashflow.lastTransactionAt
                ? relativeTime(data.cashflow.lastTransactionAt)
                : '—'}
            </dd>
          </div>
        </dl>
        <p class="fin-recent-h">{m.crm_cashflow_count({ n: data.cashflow.transactions })}</p>
      {:else}
        <p class="t-caption">{m.crm_cashflow_empty()}</p>
      {/if}
    </section>
  {:else if idv === 'financials'}
    {#if data.finance}
      <section class="card">
        <header class="card-h"><span>{m.crm_financials_title()}</span></header>
        <dl class="kv">
          <div>
            <dt>{m.crm_col_revenue()}</dt>
            <dd>{formatMoney(data.finance.revenue, 'PEN', { decimals: 0 })}</dd>
          </div>
          <div>
            <dt>{m.crm_col_invoices()}</dt>
            <dd>{data.finance.invoices}</dd>
          </div>
          <div>
            <dt>{m.crm_col_last_purchase()}</dt>
            <dd>{data.finance.lastPurchaseAt ? relativeTime(data.finance.lastPurchaseAt) : '—'}</dd>
          </div>
        </dl>
        {#if data.finance.recentInvoices.length > 0}
          <p class="fin-recent-h">{m.crm_financials_recent()}</p>
          <ul class="fin-list">
            {#each data.finance.recentInvoices as inv (inv.id)}
              <li class="fin-row">
                <a
                  href="/finances/invoices/{inv.id}"
                  class="fin-doc"
                  title={inv.documentId ?? inv.id}>{inv.item ?? inv.documentId ?? inv.id}</a
                >
                <span class="fin-date t-caption"
                  >{inv.issuedAt ? relativeTime(inv.issuedAt) : '—'}</span
                >
                <span class="fin-total">{formatMoney(inv.total)}</span>
                {#if inv.status}<span class="fin-status" data-status={inv.status}>{inv.status}</span
                  >{/if}
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {/if}
  {:else if idv === 'wins'}
    {#if data.finance && hasFeature('ai')}<CrmSimilarWins contactId={c.id} />{/if}
  {:else if idv === 'offers'}
    {#if showOffers}
      {#key `${c.orgId}:${c.id}`}
        {#if data.useOffersSlot}
          <OffersRenderer contactId={c.id} />
        {:else}
          <CrmNextOffers contactId={c.id} />
        {/if}
      {/key}
    {/if}
  {:else if idv === 'bookings'}
    <section class="card">
      <header class="card-h">
        <span>{m.sched_bookings_title()}</span>
        <a href="/scheduling/bookings/new?contact={c.id}" class="bk-new">{m.pos_appt_new()}</a>
      </header>
      {#if data.bookings.length > 0}
        <ul class="bk-list">
          {#each data.bookings as b (b.id)}
            {@const href = bookingHref(b.id)}
            <li class="bk-row">
              {#if href}
                <a {href} class="bk-title" title={b.title ?? m.crm_bookings_untitled()}>
                  {b.title ?? m.crm_bookings_untitled()}
                </a>
              {:else}
                <span class="bk-title" title={b.title ?? m.crm_bookings_untitled()}>
                  {b.title ?? m.crm_bookings_untitled()}
                </span>
              {/if}
              <span class="bk-date t-caption">{fmtBooking(b.startTime)}</span>
              <Badge>{(BOOKING_STATUS_LABEL[b.status] ?? (() => b.status))()}</Badge>
              <a
                href="/scheduling/calendar?view=day&date={dayKey(b.startTime)}"
                class="bk-cal"
                aria-label={m.crm_bookings_view_calendar()}
                title={m.crm_bookings_view_calendar()}
              >
                <CalendarClock size={iconSizes.sm} />
              </a>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="t-caption">{m.crm_bookings_empty()}</p>
      {/if}
    </section>
  {:else if idv === 'attachments'}
    <section class="card">
      <header class="card-h">
        <span>{m.attachments_title()}</span>
        <!-- Same one-line header as the bookings card: caption title left, ONE
             link-style action right. The size/type hint lives in the tooltip. -->
        <AttachmentButton
          objectType="crm_contact"
          objectId={c.id}
          size="sm"
          variant="ghost"
          hint="tooltip"
          class="card-action"
          disabled={!canAct('crm', 'edit')}
          onuploaded={() => (attachmentsRefreshKey += 1)}
        />
      </header>
      <AttachmentList objectType="crm_contact" objectId={c.id} refreshKey={attachmentsRefreshKey} />
    </section>
  {/if}
{/snippet}

<PageShell
  archetype="record-detail"
  scroll="region"
  labelledBy="crm-contact-title"
  class="crm-contact-surface"
>
  <PageHeader
    documentTitle={false}
    titleId="crm-contact-title"
    title={contactLabel(c.displayName)}
    subtitle={c.source === 'manual' ? m.crm_manual_contact() : m.crm_harvested()}
  >
    {#snippet titleContent(headingId)}
      <h1 bind:this={contactTitle} id={headingId} tabindex="-1" class="t-heading truncate">
        {contactLabel(c.displayName)}
      </h1>
    {/snippet}
    {#snippet leading()}
      <Button
        variant="ghost"
        size="sm"
        class="-ml-1"
        onclick={back.go}
        aria-label={m.crm_back_to_contacts()}
      >
        <ArrowLeft size={iconSizes.md} />
      </Button>
    {/snippet}
  </PageHeader>

  <!-- 2 columns at a 1:1 ratio: details (left, scrollable + layout-editable, whose
	     inner cards stack via a container query as the column narrows) | journey +
	     notes + channels (right, full height). Stacks on < lg. -->
  <PageBody
    padding="compact"
    scroll="region"
    class="grid gap-4 grid-cols-1 lg:grid-cols-2 lg:overflow-hidden"
  >
    <div class="left-col min-w-0 lg:min-h-0 lg:overflow-auto">
      <EditableGrid
        getItemLabel={(key) =>
          (
            ({
              connections: m.account_nav_connections(),
              details: m.crm_details(),
              guardians: m.crm_guardians(),
              funnel: m.crm_funnel_title(),
              wins: m.crm_similar_title(),
              offers: m.crm_offers_title(),
              score: m.crm_engagement_score(),
              lifecycle: m.crm_lifecycle(),
              identities: m.crm_identities(),
              cashflow: m.crm_cashflow_title(),
              financials: m.crm_financials_title(),
              bookings: m.sched_bookings_title(),
              attachments: m.attachments_title(),
            }) as Record<string, string>
          )[key] ?? m.design_card_label({ position: 1 })}
        id="crm-contact-detail-v2"
        items={gridItems}
        cols={4}
        rowHeight={96}
        canSetDefault={isAdmin.value}
        readonly={!canAct('crm', 'edit')}
      >
        {#snippet cell(idv)}{@render leftCell(idv)}{/snippet}
      </EditableGrid>
    </div>

    <div class="right-col min-w-0 flex flex-col gap-4 lg:min-h-0">
      <!-- Journey: AI-assisted milestone map, horizontal, newest → left. -->
      <section class="card">
        <header class="card-h">
          <span>{m.crm_journey_map()}</span>
          {#if canAnalyzeJourney}
            <Button
              variant="ghost"
              size="sm"
              class="reanalyze"
              onclick={analyzeJourney}
              disabled={analyzingJourney}
              loading={analyzingJourney}
              title={m.crm_journey_analyze()}
            >
              <Sparkles size={iconSizes.sm} />
              <span>{analyzingJourney ? m.crm_journey_analyzing() : m.crm_journey_analyze()}</span>
            </Button>
          {/if}
        </header>
        {#if journey.length > 0}
          <div class="jmap">
            {#each journey as ms (ms.id)}
              {@const href = ms.type === 'booking' ? bookingHref(ms.id.slice(3)) : undefined}
              <div class="jms" data-type={ms.type}>
                <span class="jms-ic">
                  {#if ms.type === 'purchase'}<ShoppingBag size={iconSizes.sm} />
                  {:else if ms.type === 'booking'}<CalendarClock size={iconSizes.sm} />
                  {:else if ms.type === 'reserve'}<Bookmark size={iconSizes.sm} />
                  {:else if ms.type === 'ai'}<Sparkles size={iconSizes.sm} />
                  {:else}<MessageCircle size={iconSizes.sm} />{/if}
                </span>
                {#if href}
                  <a class="jms-label jms-link" {href} title={ms.label}>{ms.label}</a>
                {:else}
                  <span class="jms-label" title={ms.label}>{ms.label}</span>
                {/if}
                {#if ms.detail}<span class="jms-detail">{ms.detail}</span>{/if}
                <span class="jms-date">{ms.at ? relativeTime(ms.at) : ''}</span>
              </div>
            {/each}
          </div>
        {:else}
          <p class="t-caption">{m.crm_journey_empty()}</p>
        {/if}
      </section>

      <!-- Notes: the sole notes container, chat-like, horizontal, newest → left. -->
      <section class="card">
        <header class="card-h"><span>{m.crm_notes_title()}</span></header>
        <div class="note-row">
          <input
            bind:value={noteBody}
            placeholder={m.crm_note_placeholder()}
            class="flex-1 h-[var(--control-height-md)] px-3 text-sm rounded-[var(--radius-md)] bg-bg3 border border-[var(--hairline)]"
            onkeydown={(e) => e.key === 'Enter' && addNote()}
          />
          <Button
            variant="secondary"
            size="sm"
            onclick={addNote}
            aria-label={m.crm_add_note()}
            disabled={busy || !noteBody.trim()}
            loading={busy}><Plus size={iconSizes.sm} /></Button
          >
        </div>
        {#if notes.length > 0}
          <div class="notes-strip">
            {#each notes as n (n.occurred_at)}
              <div class="note-card">
                <p class="note-text">{n.body}</p>
                <span class="note-time">{n.occurred_at ? relativeTime(n.occurred_at) : ''}</span>
              </div>
            {/each}
          </div>
        {:else}
          <p class="t-caption mt-2">{m.crm_notes_empty()}</p>
        {/if}
      </section>

      <!-- Channels: one tab per linked identity (icon only); messages per channel. -->
      <section class="card lg:flex-1 lg:min-h-0 flex flex-col">
        <header class="card-h">
          <span>{m.crm_messages_title()}</span>
          <span class="t-caption"
            >{stats ? m.crm_journey_messages({ count: stats.message_count as number }) : ''}</span
          >
        </header>
        {#if data.identities.length > 0}
          <div class="jtabs">
            {#each data.identities as id (id.id)}
              <Button
                variant="ghost"
                size="sm"
                class={`jtab ${channelTab === id.channel ? 'on' : ''}`}
                aria-pressed={channelTab === id.channel}
                onclick={() => (channelTab = id.channel)}
                title={id.channel}
                aria-label={id.channel}
              >
                <ChannelBrandIcon channel={id.channel} size={iconSizes.sm} />
              </Button>
            {/each}
          </div>
          <ContactChat
            rows={channelMsgs as never}
            contactId={c.id}
            channel={channelTab}
            canSend={data.identities.some((i) => i.channel === channelTab)}
          />
        {:else}
          <p class="t-caption">{m.crm_no_channels()}</p>
        {/if}
      </section>
    </div>
  </PageBody>
</PageShell>

<style>
  /* Derived age sits beside the stored date of birth. */
  .age-chip {
    margin-left: var(--space-2);
    padding: 0 var(--space-1);
    border-radius: var(--radius-sm);
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-size: var(--font-size-telemetry);
  }
  .menu-wrap {
    position: relative;
    display: inline-flex;
  }
  :global(.crm-contact-surface .kebab) {
    display: grid;
    place-items: center;
    width: 2rem;
    height: var(--control-height-md);
    border-radius: var(--radius-md);
    color: var(--color-foreground);
  }
  :global(.crm-contact-surface .kebab.kebab-sm) {
    width: 1.6rem;
    height: 1.6rem;
    color: var(--color-muted-foreground);
  }
  :global(.crm-contact-surface .kebab:hover) {
    background: color-mix(in srgb, var(--color-foreground) 6%, transparent);
  }
  .menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: var(--layer-popover, 41);
    min-width: 11rem;
    background: var(--color-card);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-overlay);
    padding: var(--space-1, 4px);
  }
  :global(.crm-contact-surface .mi) {
    display: flex;
    align-items: center;
    gap: var(--space-2, 8px);
    width: 100%;
    padding: var(--space-2, 8px) var(--space-2, 8px);
    border-radius: var(--radius-sm);
    font-size: var(--font-size-body, 14px);
    text-align: left;
    color: var(--color-foreground);
  }
  :global(.crm-contact-surface .mi:hover) {
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
  }
  :global(.crm-contact-surface .mi:disabled) {
    opacity: 0.5;
    cursor: not-allowed;
  }
  :global(.crm-contact-surface .mi:disabled:hover) {
    background: none;
  }
  :global(.crm-contact-surface .mi.danger) {
    color: var(--color-destructive);
  }
  :global(.crm-contact-surface .mi.danger:hover) {
    background: color-mix(in srgb, var(--color-destructive) 12%, transparent);
  }
  .msep {
    height: 1px;
    background: var(--hairline);
    margin: var(--space-1, 4px) 0;
  }

  .score-hover {
    position: relative;
    display: inline-flex;
  }
  .formula-pop {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: var(--layer-popover, 30);
    width: 16rem;
    padding: var(--space-2, 8px) var(--space-3, 12px);
    background: var(--color-card);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-overlay);
    opacity: 0;
    transform: translateY(-3px);
    pointer-events: none;
    transition:
      opacity var(--duration-fast),
      transform var(--duration-fast);
  }
  .score-hover:hover .formula-pop {
    opacity: 1;
    transform: translateY(0);
  }
  .card {
    border: 1px solid var(--hairline);
    border-radius: var(--radius-lg);
    background: var(--color-card);
    padding: var(--space-3, 12px) var(--space-4, 16px);
  }
  .origin {
    margin: var(--space-3) 0 0;
    color: var(--color-text-secondary);
  }
  .optout {
    margin-top: var(--space-3);
  }
  .card-h {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2, 8px);
    font-size: var(--font-size-caption, 12px);
    font-weight: 600;
    color: var(--color-muted-foreground);
    text-transform: uppercase;
    letter-spacing: 0.03em;
    margin-bottom: var(--space-2, 8px);
  }
  .formula {
    padding: var(--space-1, 4px) 0;
  }
  .formula.sub {
    color: var(--color-muted-foreground);
    font-size: var(--font-size-body, 14px);
  }
  .kv {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--space-2, 8px) var(--space-4, 16px);
    margin-top: var(--space-3, 12px);
  }
  .kv dt {
    font-size: var(--font-size-caption, 12px);
    color: var(--color-muted-foreground);
  }
  .kv dd {
    font-size: var(--font-size-body, 14px);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-field-gap, 8px);
    margin-bottom: var(--space-3, 12px);
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2, 8px);
    align-items: center;
  }
  :global(.crm-contact-surface .addtag) {
    height: 1.6rem;
    font-size: var(--font-size-caption, 12px);
    border-radius: var(--radius-full);
    background: var(--color-bg3);
    border: 1px dashed var(--hairline);
    padding: 0 var(--space-2);
  }
  .ids {
    display: flex;
    flex-direction: column;
    gap: var(--space-1, 4px);
  }
  .ids li {
    display: flex;
    justify-content: space-between;
    gap: var(--space-2, 8px);
    font-size: var(--font-size-body, 14px);
  }
  .ids .chan {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2, 8px);
    font-weight: 600;
    text-transform: capitalize;
    color: var(--color-muted-foreground);
  }
  .ids .ext {
    color: var(--color-muted-foreground);
    font-variant-numeric: tabular-nums;
  }
  .note-row {
    display: flex;
    gap: var(--space-2, 8px);
  }

  /* re-analyze button (mirrors CrmFunnel) */
  :global(.crm-contact-surface .reanalyze) {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1, 4px);
    font-size: var(--font-size-caption, 12px);
    font-weight: 500;
    text-transform: none;
    letter-spacing: 0;
    color: var(--color-link);
    padding: var(--space-1, 4px) var(--space-2, 8px);
    border-radius: var(--radius-md);
  }
  :global(.crm-contact-surface .reanalyze:hover) {
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
  }
  :global(.crm-contact-surface .reanalyze:disabled) {
    opacity: 0.6;
  }

  /* Journey map — horizontal milestone strip, newest (first) on the LEFT. */
  .jmap {
    display: flex;
    gap: var(--space-2, 8px);
    overflow-x: auto;
    padding: var(--space-0-5, 2px) 0 var(--space-2, 8px);
    scrollbar-width: thin;
  }
  .jms {
    flex: 0 0 auto;
    width: 9.5rem;
    min-height: 4.2rem;
    display: flex;
    flex-direction: column;
    gap: var(--space-1, 4px);
    padding: var(--space-2, 8px) var(--space-2, 8px);
    border-radius: var(--radius-md);
    border: 1px solid var(--hairline);
    background: var(--color-bg3);
    position: relative;
  }
  .jms-ic {
    display: grid;
    place-items: center;
    width: 1.5rem;
    height: 1.5rem;
    border-radius: var(--radius-full);
    color: var(--color-text-secondary);
    background: var(--color-surface-2);
  }
  .jms[data-type='purchase'] .jms-ic {
    color: var(--color-success-fg);
    background: var(--color-success-surface);
  }
  .jms-label {
    font-size: var(--font-size-caption, 12px);
    font-weight: 600;
    line-height: 1.2;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .jms-link {
    color: var(--color-link);
  }
  .jms-link:hover {
    text-decoration: underline;
  }
  .jms-detail {
    font-size: var(--font-size-caption, 12px);
    color: var(--color-muted-foreground);
    font-variant-numeric: tabular-nums;
  }
  .jms-date {
    margin-top: auto;
    font-size: var(--font-size-caption, 12px);
    color: var(--color-muted-foreground);
  }

  /* Notes — chat-like horizontal strip, newest (first) on the LEFT. */
  .notes-strip {
    display: flex;
    gap: var(--space-2, 8px);
    overflow-x: auto;
    padding: var(--space-2, 8px) 0 var(--space-1, 4px);
    scrollbar-width: thin;
  }
  .note-card {
    flex: 0 0 auto;
    width: 12rem;
    display: flex;
    flex-direction: column;
    gap: var(--space-1, 4px);
    padding: var(--space-2, 8px) var(--space-2, 8px);
    border-radius: var(--radius-lg);
    border-bottom-left-radius: 0.2rem;
    background: var(--color-surface-3);
    border: 1px solid var(--hairline);
  }
  .note-text {
    font-size: var(--font-size-body, 14px);
    line-height: 1.3;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .note-time {
    font-size: var(--font-size-caption, 12px);
    color: var(--color-muted-foreground);
  }

  /* channel tabs (icon-only; one per linked identity) */
  .jtabs {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1, 4px);
    margin-bottom: var(--space-2, 8px);
  }
  :global(.crm-contact-surface .jtab) {
    display: inline-grid;
    place-items: center;
    width: 2rem;
    height: var(--control-height-md);
    border-radius: var(--radius-md);
    border: 1px solid var(--hairline);
    color: var(--color-muted-foreground);
    background: var(--color-bg3);
  }
  :global(.crm-contact-surface .jtab:hover) {
    color: var(--color-foreground);
  }
  :global(.crm-contact-surface .jtab.on) {
    color: var(--color-link);
    border-color: color-mix(in srgb, var(--color-accent) 55%, transparent);
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  }

  /* custom-field metadata */
  .icon-btn {
    display: grid;
    place-items: center;
    width: 1.6rem;
    height: 1.6rem;
    border-radius: var(--radius-md);
    color: var(--color-muted-foreground);
    flex-shrink: 0;
  }
  .icon-btn:hover {
    background: color-mix(in srgb, var(--color-foreground) 6%, transparent);
    color: var(--color-foreground);
  }
  .icon-btn.ghost {
    opacity: 0.4;
  }
  .add-sep {
    font-size: var(--font-size-caption, 12px);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--color-muted-foreground);
    opacity: 0.7;
    margin: var(--space-3, 12px) 0 var(--space-2, 8px);
    padding-top: var(--space-2, 8px);
    border-top: 1px dashed var(--hairline);
  }
  .meta-edit {
    display: flex;
    flex-direction: column;
    gap: var(--space-2, 8px);
  }
  .std-edit-row {
    display: grid;
    grid-template-columns: 1.1rem minmax(4rem, max-content) 1fr;
    align-items: center;
    gap: var(--space-2, 8px);
  }
  .std-ic {
    display: grid;
    place-items: center;
    color: var(--color-muted-foreground);
  }
  .std-edit-label {
    font-size: var(--font-size-caption, 12px);
    color: var(--color-muted-foreground);
  }
  .dni-input {
    display: flex;
    align-items: center;
    gap: var(--space-2, 8px);
    min-width: 0;
  }
  .dni-input .meta-val {
    flex: 1;
    min-width: 0;
  }
  .dni-result {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2, 8px);
    margin-left: calc(1.1rem + var(--space-2, 8px));
    padding: var(--space-2, 8px);
    border-radius: var(--radius-md);
    background: var(--color-bg3);
    border: 1px solid var(--hairline);
  }
  .dni-hit-info {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5, 2px);
    min-width: 0;
  }
  .dni-hit-title {
    font-size: var(--font-size-caption, 12px);
    color: var(--color-success-fg);
    font-weight: 600;
  }
  .dni-hit-fields {
    font-size: var(--font-size-body, 14px);
    color: var(--color-foreground);
  }
  .dni-msg {
    font-size: var(--font-size-body, 14px);
    color: var(--color-muted-foreground);
  }
  .dni-msg-err {
    color: var(--color-danger-fg);
  }
  .meta-row {
    display: flex;
    align-items: center;
    gap: var(--space-2, 8px);
  }
  .meta-key,
  .meta-val,
  .dob-edit :global(.meta-val) {
    height: 1.8rem;
    padding: 0 var(--space-2);
    font-size: var(--font-size-body, 14px);
    border-radius: var(--radius-md);
    background: var(--color-bg3);
    border: 1px solid var(--hairline);
  }
  .meta-key {
    width: 8rem;
    flex-shrink: 0;
    text-transform: capitalize;
  }
  .meta-val,
  .dob-edit :global(.meta-val) {
    flex: 1;
    min-width: 0;
  }
  .meta-row.new {
    opacity: 0.85;
  }
  .meta-actions {
    display: flex;
    gap: var(--space-2, 8px);
    margin-top: var(--space-1, 4px);
  }

  /* Financials card */
  .fin-recent-h {
    font-size: var(--font-size-caption, 12px);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    color: var(--color-muted-foreground);
    margin: var(--space-2, 8px) 0 var(--space-2, 8px);
  }
  .fin-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5, 2px);
  }
  .fin-row {
    display: grid;
    grid-template-columns: 1fr auto auto auto;
    align-items: center;
    gap: var(--space-2, 8px);
    padding: var(--space-1, 4px) 0;
    font-size: var(--font-size-body, 14px);
    border-top: 1px solid var(--hairline);
  }
  .fin-doc {
    color: var(--color-link);
    font-variant-numeric: tabular-nums;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fin-doc:hover {
    text-decoration: underline;
  }
  .fin-date {
    color: var(--color-muted-foreground);
  }
  .fin-total {
    font-variant-numeric: tabular-nums;
    font-weight: 500;
  }
  .fin-status {
    padding: var(--space-0-5, 2px) var(--space-2, 8px);
    border-radius: var(--radius-full);
    font-size: var(--font-size-caption, 12px);
    font-weight: 600;
    text-transform: capitalize;
    background: color-mix(in srgb, var(--color-muted-foreground) 15%, transparent);
    color: var(--color-muted-foreground);
  }
  .fin-status[data-status='paid'] {
    background: color-mix(in srgb, var(--color-success) 16%, transparent);
    color: var(--color-success);
  }
  .fin-status[data-status='partial'],
  .fin-status[data-status='pending'] {
    background: color-mix(in srgb, var(--color-warning) 16%, transparent);
    color: var(--color-warning);
  }
  .fin-status[data-status='void'] {
    background: color-mix(in srgb, var(--color-destructive) 14%, transparent);
    color: var(--color-destructive);
  }

  /* Bookings card */
  :global(.crm-contact-surface .bk-new),
  :global(.crm-contact-surface .card-h .card-action) {
    font-size: var(--font-size-caption, 12px);
    color: var(--color-link);
  }
  :global(.crm-contact-surface .card-h .card-action) {
    height: auto;
    min-height: 0;
    padding: 0;
    border: 0;
    font-weight: inherit;
    line-height: inherit;
    text-transform: inherit;
    letter-spacing: inherit;
  }
  /* Button's inner row span carries its own fixed height (governance: "Button
     slot trap") — collapse it too so the header stays one caption line tall. */
  :global(.crm-contact-surface .card-h .card-action > span) {
    height: auto;
    min-height: 0;
    gap: var(--space-1, 4px);
  }
  :global(.crm-contact-surface .bk-new:hover) {
    text-decoration: underline;
  }
  .bk-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5, 2px);
  }
  .bk-row {
    display: grid;
    grid-template-columns: 1fr auto auto auto;
    align-items: center;
    gap: var(--space-2, 8px);
    padding: var(--space-1, 4px) 0;
    font-size: var(--font-size-body, 14px);
    border-top: 1px solid var(--hairline);
  }
  .bk-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  a.bk-title {
    color: var(--color-link);
  }
  a.bk-title:hover {
    text-decoration: underline;
  }
  .bk-date {
    white-space: nowrap;
  }
  .bk-cal {
    display: inline-flex;
    color: var(--color-muted-foreground);
  }
  .bk-cal:hover {
    color: var(--color-link);
  }
  .dob-edit {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-2, 8px);
    min-width: 0;
  }
  .guardian-add {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-2, 8px);
    margin-top: var(--space-2, 8px);
  }
</style>
