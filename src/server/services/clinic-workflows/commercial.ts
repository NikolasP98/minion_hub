import { z } from 'zod';
import { annotation, instant, key, reject, text, type ClinicRole } from './clinical';

const cents = z.number().int().min(0).max(999_999_999);
const positive = cents.min(1);
const offerSchema = z.object({
  id: key,
  product: key,
  kind: z.enum(['medical', 'catalogue']),
  at: instant,
  status: z.enum(['available', 'rejected']),
  evaluated: z.boolean(),
  evaluatedAt: instant.optional(),
  evaluationEvents: z.array(z.object({ at: instant, approved: z.boolean() })).default([]),
});
const quotedLine = z.object({
  id: key,
  product: key,
  qty: z.number().int().min(1).max(9999),
  quoted: cents,
  discount: cents,
  discountKey: z.union([key, z.literal('')]),
});
const lineSchema = quotedLine.extend({
  label: annotation,
  active: z.boolean(),
  requiresEvaluation: z.boolean(),
  performable: z.boolean().default(false),
  pricedAt: instant.optional(),
  approvedFree: z.boolean().default(false),
});
const allocations = z
  .array(z.object({ id: key, line: key, amount: positive }))
  .min(1)
  .max(50);
const paymentSchema = z.object({
  id: key,
  method: key,
  received: positive,
  allocations,
  at: instant,
});
const movementSchema = z.object({
  mode: z.enum(['refund', 'reverse']),
  reason: annotation,
  method: text,
  at: instant,
  allocations: z
    .array(z.object({ allocation: key, amount: positive }))
    .min(1)
    .max(50),
});
const followUpSchema = z.object({
  id: key,
  offer: key,
  status: z.enum(['scheduled', 'completed', 'cancelled']),
  at: instant,
  result: text,
  note: text,
});

export const commercialState = z.object({
  offers: z.array(offerSchema),
  lines: z.array(lineSchema).default([]),
  payments: z.array(paymentSchema).default([]),
  movements: z.array(movementSchema).default([]),
  followUps: z.array(followUpSchema).default([]),
  closedLines: z.array(z.object({ id: key, reason: annotation, at: instant })).default([]),
  pricingLocked: z.boolean().optional(),
});
type Commercial = z.infer<typeof commercialState>;

export const commercialCommand = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('offer'),
    id: key,
    product: key,
    kind: z.enum(['medical', 'catalogue']),
  }),
  z.object({ type: z.literal('decline'), id: key }),
  z.object({ type: z.literal('evaluate'), id: key, approved: z.boolean() }),
  z.object({ type: z.literal('sale'), lines: z.array(quotedLine).min(1).max(50) }),
  z.object({ type: z.literal('payment'), id: key, method: key, received: positive, allocations }),
  movementSchema
    .omit({ at: true })
    .extend({ type: z.literal('adjust'), confirmed: z.boolean().optional() }),
  z.object({ type: z.literal('void'), reason: annotation, lines: z.array(key).min(1).max(50) }),
  followUpSchema.extend({ type: z.literal('follow-up') }),
]);

export type CommercialPolicy = {
  catalogue?: string[];
  prices: Array<{
    product: string;
    label: string;
    unit: number;
    requiresEvaluation: boolean;
    performable?: boolean;
  }>;
  discountRules?: { key: string; maximumCents: number; maximumBasisPoints: number }[];
  methods: string[];
  evaluatedProducts: string[];
  handleCash?: boolean;
};

export const newCommercial = (): Commercial => ({
  offers: [],
  lines: [],
  payments: [],
  movements: [],
  followUps: [],
  closedLines: [],
});
const sellers = ['closer', 'commercial'];
const cashiers = ['cashier', 'commercial'];
const followUpRoles = ['closer', 'commercial'];
const lineNet = (line: z.infer<typeof lineSchema>) => line.qty * line.quoted - line.discount;

export function paymentAllocations(state: Commercial) {
  const effects = new Map<string, { refund: number; reversal: number }>();
  for (const movement of state.movements) {
    for (const part of movement.allocations) {
      const effect = effects.get(part.allocation) ?? { refund: 0, reversal: 0 };
      if (movement.mode === 'refund') effect.refund += part.amount;
      else effect.reversal += part.amount;
      effects.set(part.allocation, effect);
    }
  }
  return state.payments.flatMap((payment) =>
    payment.allocations.map((allocation) => {
      const { refund, reversal } = effects.get(allocation.id) ?? { refund: 0, reversal: 0 };
      return {
        ...allocation,
        payment: payment.id,
        method: payment.method,
        refund,
        remaining: allocation.amount - refund - reversal,
      };
    }),
  );
}

export function balances(state: Commercial) {
  const active = state.lines.filter((line) => line.active);
  const allocationRows = paymentAllocations(state);
  const lines = active.map((line) => {
    const parts = allocationRows.filter((allocation) => allocation.line === line.id);
    const net = lineNet(line) - parts.reduce((sum, row) => sum + row.refund, 0);
    const paid = parts.reduce((sum, row) => sum + row.remaining, 0);
    return { id: line.id, total: net, paid, open: net - paid };
  });
  const total = lines.reduce((sum, line) => sum + line.total, 0);
  const paid = lines.reduce((sum, line) => sum + line.paid, 0);
  return {
    lines,
    total,
    paid,
    open: total - paid,
    status:
      state.lines.length === 0
        ? 'draft'
        : active.length === 0
          ? 'void'
          : total === 0 && active.some((line) => lineNet(line) > 0)
            ? 'refunded'
            : total === paid
              ? 'paid'
              : paid > 0
                ? 'partial'
                : 'pending',
  };
}

export function evolveCommercial(
  current: Commercial,
  command: z.infer<typeof commercialCommand>,
  role: ClinicRole,
  now: string,
  policy: CommercialPolicy,
): Commercial {
  const state = structuredClone(current);
  const offer = 'id' in command ? state.offers.find((row) => row.id === command.id) : undefined;
  if (command.type === 'offer') {
    if (
      offer ||
      !(
        policy.catalogue?.includes(command.product) ??
        policy.prices.some((price) => price.product === command.product)
      ) ||
      !(command.kind === 'medical' ? role === 'doctor' : sellers.includes(role))
    )
      return reject('offer');
    state.offers.push({
      id: command.id,
      product: command.product,
      kind: command.kind,
      at: now,
      status: 'available',
      evaluated: false,
      evaluationEvents: [],
    });
  } else if (command.type === 'evaluate') {
    if (role !== 'doctor' || !offer || !policy.evaluatedProducts.includes(offer.product))
      return reject('evaluate');
    offer.evaluated = command.approved;
    offer.evaluatedAt = now;
    offer.evaluationEvents.push({ at: now, approved: command.approved });
  } else if (command.type === 'decline') {
    if (
      !offer ||
      !sellers.includes(role) ||
      state.lines.some((line) => line.id === offer.id && line.active)
    )
      return reject('decline');
    offer.status = 'rejected';
  } else if (command.type === 'sale') {
    if (
      !sellers.includes(role) ||
      state.pricingLocked ||
      state.payments.length ||
      state.closedLines.length
    )
      return reject('sale-locked');
    if (new Set(command.lines.map((line) => line.id)).size !== command.lines.length)
      return reject('sale-duplicate');
    state.lines = command.lines.map((line) => {
      const price = policy.prices.find((row) => row.product === line.product);
      const offered = state.offers.find(
        (row) => row.id === line.id && row.product === line.product && row.status === 'available',
      );
      const discount = policy.discountRules?.find((rule) => rule.key === line.discountKey);
      if (
        !offered ||
        !price ||
        price.unit !== line.quoted ||
        line.qty * price.unit > 999_999_999 ||
        line.discount > line.qty * price.unit ||
        (line.discount > 0 &&
          (!discount ||
            line.discount > discount.maximumCents ||
            line.discount * 10000 > line.qty * price.unit * discount.maximumBasisPoints))
      )
        return reject('sale-price');
      return {
        ...line,
        label: price.label,
        active: true,
        requiresEvaluation: price.requiresEvaluation,
        performable: price.performable === true,
        pricedAt: now,
        approvedFree:
          price.unit === 0 || (Boolean(discount) && line.discount === line.qty * price.unit),
      };
    });
    if (state.lines.reduce((sum, line) => sum + line.qty * line.quoted, 0) > 999_999_999)
      return reject('sale-overflow');
  } else if (command.type === 'follow-up') {
    const existing = state.followUps.find((row) => row.id === command.id);
    const recommendation = state.offers.find(
      (row) => row.id === command.offer && row.kind === 'medical',
    );
    const rows = state.followUps.filter((row) => row.offer === command.offer);
    const latest = rows
      .slice()
      .reverse()
      .filter((row) => row.status === 'completed')
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    const available =
      recommendation?.status === 'available' &&
      !state.lines.some((line) => line.id === command.offer && line.active);
    if (
      !followUpRoles.includes(role) ||
      !recommendation ||
      (existing && (existing.status !== 'scheduled' || existing.offer !== command.offer)) ||
      (!available && !(existing && command.status === 'cancelled')) ||
      (command.status === 'scheduled' &&
        (latest?.result === 'NO_CONTACTAR' || Date.parse(command.at) < Date.parse(now))) ||
      (command.status === 'completed' &&
        (!command.result || Date.parse(command.at) > Date.parse(now))) ||
      (command.status !== 'cancelled' && Date.parse(command.at) < Date.parse(recommendation.at))
    )
      return reject('follow-up');
    const row = followUpSchema.parse(command);
    if (existing) Object.assign(existing, row);
    else state.followUps.push(row);
    if (
      command.status === 'completed' &&
      command.result === 'NO_CONTACTAR' &&
      (!latest || Date.parse(latest.at) <= Date.parse(command.at))
    ) {
      for (const pending of rows.filter((r) => r.status === 'scheduled'))
        pending.status = 'cancelled';
    }
  } else {
    if (!policy.handleCash || !cashiers.includes(role)) return reject('cashier');
    const allocations = paymentAllocations(state);
    const summary = balances(state);
    switch (command.type) {
      case 'payment': {
        const lineIds = new Set(command.allocations.map((row) => row.line));
        const allocationIds = new Set(command.allocations.map((row) => row.id));
        if (
          !policy.methods.includes(command.method) ||
          state.payments.some((row) => row.id === command.id) ||
          command.allocations.length !== lineIds.size ||
          allocationIds.size !== lineIds.size ||
          command.allocations.some(
            (part) =>
              allocations.some((prior) => prior.id === part.id) ||
              part.amount > (summary.lines.find((line) => line.id === part.line)?.open ?? 0),
          ) ||
          command.allocations.reduce((sum, row) => sum + row.amount, 0) !== command.received
        )
          return reject('payment-split');
        state.payments.push(paymentSchema.parse({ ...command, at: now }));
        break;
      }
      case 'adjust':
        if (
          !command.reason.trim() ||
          (command.mode === 'refund' &&
            (!command.confirmed ||
              !policy.methods.includes(command.method) ||
              new Set(
                command.allocations.map(
                  (part) => allocations.find((row) => row.id === part.allocation)?.payment,
                ),
              ).size !== 1)) ||
          new Set(command.allocations.map((row) => row.allocation)).size !==
            command.allocations.length ||
          command.allocations.some(
            (row) =>
              row.amount >
              (allocations.find((allocation) => allocation.id === row.allocation)?.remaining ?? 0),
          )
        )
          return reject('refund');
        state.movements.push(
          movementSchema.parse({
            ...command,
            method: command.mode === 'reverse' ? '' : command.method,
            at: now,
          }),
        );
        break;
      case 'void':
        for (const id of command.lines) {
          const line = state.lines.find((entry) => entry.id === id && entry.active);
          if (
            !line ||
            !command.reason.trim() ||
            summary.lines.some((entry) => entry.id === id && entry.paid !== 0)
          )
            return reject('void');
          line.active = false;
          state.closedLines.push({ id, reason: command.reason, at: now });
        }
        break;
    }
  }
  return state;
}
