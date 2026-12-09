import { z } from "zod";

export const ripioEnvelopeSchema = <T extends z.ZodTypeAny>(dataSchema: T) =>
  z.object({
    error_code: z.union([z.number(), z.string()]).nullable().optional(),
    message: z.string().nullable().optional(),
    data: dataSchema.nullable(),
  });

export const ripioServerTimeSchema = z.object({
  timestamp: z.coerce.number(),
});

export const ripioPairSchema = z.object({
  symbol: z.string(),
  base: z.string(),
  quote: z.string(),
  min_amount: z.coerce.number(),
  min_value: z.coerce.number(),
  price_tick: z.coerce.number(),
  amount_tick: z.coerce.number(),
  enabled: z.boolean(),
});

export const ripioTickerSchema = z.object({
  pair: z.string(),
  ask: z.coerce.number(),
  bid: z.coerce.number(),
  last: z.coerce.number(),
  high: z.coerce.number(),
  low: z.coerce.number(),
  date: z.string().optional(),
});

export const ripioBookLevelSchema = z.object({
  price: z.coerce.number(),
  amount: z.coerce.number(),
});

export const ripioOrderBookL2Schema = z.object({
  pair: z.string().optional(),
  asks: z.array(ripioBookLevelSchema),
  bids: z.array(ripioBookLevelSchema),
});

export const ripioBalanceSchema = z.object({
  currency_code: z.string(),
  available_amount: z.coerce.number(),
  locked_amount: z.coerce.number(),
  last_update: z.string().optional(),
});

export const ripioTradingFeeSchema = z.object({
  side: z.enum(["buy", "sell"]),
  maker: z.coerce.number(),
  taker: z.coerce.number(),
});

export const ripioOrderSchema = z.object({
  id: z.string(),
  external_id: z.string().nullable().optional(),
  pair: z.string(),
  side: z.enum(["buy", "sell"]),
  type: z.enum(["limit", "market"]).optional().default("limit"),
  status: z.enum(["open", "executed_partially", "executed_completely", "canceled"]),
  price: z.coerce.number().optional().default(0),
  requested_amount: z.coerce.number().optional().default(0),
  executed_amount: z.coerce.number().optional().default(0),
  remaining_amount: z.coerce.number().optional().default(0),
  remaining_value: z.coerce.number().optional().default(0),
  create_date: z.string().optional(),
  update_date: z.string().optional(),
});

export const ripioOpenOrdersPageSchema = z.object({
  orders: z.array(ripioOrderSchema),
  c: z.string().nullable().optional(),
});

export const ripioWsTicketSchema = z.object({
  ticket: z.string(),
});

export const ripioWsMessageSchema = z.object({
  id: z.number(),
  topic: z.string(),
  timestamp: z.coerce.number().optional(),
  body: z.unknown(),
});

export const ripioWsTradeBodySchema = z.object({
  id: z.string(),
  pair: z.string(),
  price: z.coerce.number(),
  amount: z.coerce.number(),
  taker_side: z.enum(["buy", "sell"]).optional().default("buy"),
  timestamp: z.coerce.number().optional(),
});

export const ripioWsOrderStatusBodySchema = z.object({
  id: z.string(),
  status: z.enum(["open", "executed_partially", "executed_completely", "canceled"]),
  type: z.enum(["limit", "market"]).optional().default("limit"),
  side: z.enum(["buy", "sell"]),
  pair: z.string(),
  price: z.coerce.number().optional().default(0),
  amount: z.coerce.number().optional().default(0),
  executed_amount: z.coerce.number().optional().default(0),
  remaining_amount: z.coerce.number().optional().default(0),
  average_execution_price: z.coerce.number().optional().default(0),
  external_id: z.string().nullable().optional(),
  updated_at: z.string().optional(),
});

export const ripioWsUserTradeBodySchema = z.object({
  trade: z.object({
    id: z.string(),
    amount: z.coerce.number(),
    price: z.coerce.number(),
    total_value: z.coerce.number(),
    side: z.enum(["buy", "sell"]),
    taker_or_maker: z.string().optional(),
    fee: z.coerce.number(),
    fee_currency: z.string(),
    pair_code: z.string(),
    your_order_id: z.string().optional(),
    timestamp: z.coerce.number().optional(),
  }),
});
