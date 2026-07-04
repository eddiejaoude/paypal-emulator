import type {
  Order,
  BillingPlan,
  Subscriber,
  WebhookEndpoint,
  WebhookEvent,
  DashboardStats,
  ApiLog,
  OrderWithTimeline,
} from "@/types";

export const mockStats: DashboardStats = {
  totalRevenue: 24863.5,
  successfulOrders: 312,
  activeSubscriptions: 546,
  webhookSuccessRate: 98.2,
  currency: "USD",
};

export const mockOrders: Order[] = [
  {
    id: "ORD-8F3K2P",
    status: "COMPLETED",
    amount: 149.99,
    currency: "USD",
    customer: "sarah.chen@email.com",
    createdAt: "2026-06-14T14:23:01Z",
    intent: "CAPTURE",
  },
  {
    id: "ORD-2M9X7Q",
    status: "PENDING",
    amount: 79.0,
    currency: "USD",
    customer: "marcus.obi@email.com",
    createdAt: "2026-06-14T11:45:22Z",
    intent: "CAPTURE",
  },
  {
    id: "ORD-6L4N1R",
    status: "COMPLETED",
    amount: 299.0,
    currency: "USD",
    customer: "priya.sharma@email.com",
    createdAt: "2026-06-13T09:12:44Z",
    intent: "CAPTURE",
  },
  {
    id: "ORD-4P7H5T",
    status: "VOIDED",
    amount: 49.99,
    currency: "USD",
    customer: "tom.wright@email.com",
    createdAt: "2026-06-13T16:30:11Z",
    intent: "AUTHORIZE",
  },
  {
    id: "ORD-9K8J3W",
    status: "COMPLETED",
    amount: 199.0,
    currency: "USD",
    customer: "elena.kozlov@email.com",
    createdAt: "2026-06-12T20:05:33Z",
    intent: "CAPTURE",
  },
  {
    id: "ORD-5V2N8Y",
    status: "REFUNDED",
    amount: 89.0,
    currency: "USD",
    customer: "james.park@email.com",
    createdAt: "2026-06-12T15:41:09Z",
    intent: "CAPTURE",
  },
  {
    id: "ORD-3R7T1X",
    status: "DECLINED",
    amount: 249.0,
    currency: "USD",
    customer: "amira.hassan@email.com",
    createdAt: "2026-06-11T10:17:55Z",
    intent: "CAPTURE",
  },
  {
    id: "ORD-1B4D6M",
    status: "COMPLETED",
    amount: 59.0,
    currency: "USD",
    customer: "luca.bianchi@email.com",
    createdAt: "2026-06-11T08:02:18Z",
    intent: "CAPTURE",
  },
  // sarah.chen — three historical orders before her subscription, showing
  // the common journey: one-time buyer → repeat → declined → subscriber
  {
    id: "ORD-7A1C4J",
    status: "COMPLETED",
    amount: 49.0,
    currency: "USD",
    customer: "sarah.chen@email.com",
    createdAt: "2026-01-22T10:14:33Z",
    intent: "CAPTURE",
  },
  {
    id: "ORD-2R5P8M",
    status: "COMPLETED",
    amount: 149.99,
    currency: "USD",
    customer: "sarah.chen@email.com",
    createdAt: "2026-03-08T16:42:19Z",
    intent: "CAPTURE",
  },
  {
    id: "ORD-6D3K9N",
    status: "DECLINED",
    amount: 299.0,
    currency: "USD",
    customer: "sarah.chen@email.com",
    createdAt: "2026-04-01T09:05:44Z",
    intent: "CAPTURE",
  },
  // elena.kozlov — two additional orders: a small one, then one that was refunded
  {
    id: "ORD-4F7L2Q",
    status: "COMPLETED",
    amount: 59.0,
    currency: "USD",
    customer: "elena.kozlov@email.com",
    createdAt: "2026-02-10T11:30:22Z",
    intent: "CAPTURE",
  },
  {
    id: "ORD-8H5T3Y",
    status: "REFUNDED",
    amount: 199.0,
    currency: "USD",
    customer: "elena.kozlov@email.com",
    createdAt: "2026-04-18T14:22:07Z",
    intent: "CAPTURE",
  },
];

export const mockPlans: BillingPlan[] = [
  {
    id: "P-7K23456789",
    name: "Pro Monthly",
    description: "Full access to all features, billed monthly",
    price: 29.0,
    currency: "USD",
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 142,
    status: "ACTIVE",
    createdAt: "2026-01-15T10:00:00Z",
  },
  {
    id: "P-3M89123456",
    name: "Starter Monthly",
    description: "Core features for individuals and small teams",
    price: 9.0,
    currency: "USD",
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 381,
    status: "ACTIVE",
    createdAt: "2026-01-15T10:00:00Z",
  },
  {
    id: "P-1X56789012",
    name: "Enterprise Annual",
    description: "Unlimited seats, priority support, SLA",
    price: 499.0,
    currency: "USD",
    interval: "YEAR",
    intervalCount: 1,
    subscribers: 23,
    status: "ACTIVE",
    createdAt: "2026-02-01T10:00:00Z",
  },
  {
    id: "P-9Q34567890",
    name: "Legacy Basic",
    description: "Deprecated starter plan — no new signups",
    price: 5.0,
    currency: "USD",
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 0,
    status: "INACTIVE",
    createdAt: "2025-06-01T10:00:00Z",
  },
];

export const mockSubscribers: Subscriber[] = [
  {
    id: "I-BW452GLLEP1G",
    planId: "P-7K23456789",
    planName: "Pro Monthly",
    email: "sarah.chen@email.com",
    status: "ACTIVE",
    nextBillingDate: "2026-07-14T00:00:00Z",
    amount: 29.0,
    currency: "USD",
    createdAt: "2026-05-14T09:30:00Z",
  },
  {
    id: "I-KX8Y7MMAJL0W",
    planId: "P-3M89123456",
    planName: "Starter Monthly",
    email: "marcus.obi@email.com",
    status: "SUSPENDED",
    nextBillingDate: "2026-07-01T00:00:00Z",
    amount: 9.0,
    currency: "USD",
    createdAt: "2026-04-01T14:00:00Z",
  },
  {
    id: "I-JF391MRXHX93",
    planId: "P-1X56789012",
    planName: "Enterprise Annual",
    email: "acme-corp@enterprise.com",
    status: "ACTIVE",
    nextBillingDate: "2027-02-01T00:00:00Z",
    amount: 499.0,
    currency: "USD",
    createdAt: "2026-02-01T11:00:00Z",
  },
  {
    id: "I-PA2G8N7KQ4RT",
    planId: "P-3M89123456",
    planName: "Starter Monthly",
    email: "priya.sharma@email.com",
    status: "CANCELLED",
    nextBillingDate: "—",
    amount: 9.0,
    currency: "USD",
    createdAt: "2026-03-10T16:00:00Z",
  },
  // elena.kozlov upgraded to Pro Monthly after two one-time purchases
  {
    id: "I-EK2JK7MNPX41",
    planId: "P-7K23456789",
    planName: "Pro Monthly",
    email: "elena.kozlov@email.com",
    status: "ACTIVE",
    nextBillingDate: "2026-07-12T00:00:00Z",
    amount: 29.0,
    currency: "USD",
    createdAt: "2026-05-12T08:20:00Z",
  },
];

export const mockWebhookEndpoints: WebhookEndpoint[] = [
  {
    id: "WH-2VB21910VR872723N",
    url: "https://yourapp.com/api/webhooks/paypal",
    events: [
      "PAYMENT.CAPTURE.COMPLETED",
      "PAYMENT.CAPTURE.DENIED",
      "BILLING.SUBSCRIPTION.CREATED",
      "BILLING.SUBSCRIPTION.CANCELLED",
    ],
    createdAt: "2026-01-20T09:00:00Z",
  },
  {
    id: "WH-9XY44837DB152890P",
    url: "https://yourapp.com/api/webhooks/paypal-refunds",
    events: ["PAYMENT.CAPTURE.REFUNDED", "PAYMENT.CAPTURE.REVERSED"],
    createdAt: "2026-03-05T14:30:00Z",
  },
];

export const mockWebhookEvents: WebhookEvent[] = [
  {
    id: "WH-3AB23456789",
    type: "PAYMENT.CAPTURE.COMPLETED",
    status: "DELIVERED",
    resourceId: "CAP-8F3K2P",
    relatedOrderId: "ORD-8F3K2P",
    resourceType: "capture",
    timestamp: "2026-06-14T14:23:01Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-06-14T14:23:02Z",
        httpStatus: 200,
        latencyMs: 187,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-3AB23456789",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      create_time: "2026-06-14T14:23:01Z",
      resource_type: "capture",
      summary: "Payment completed for $149.99 USD",
      resource: {
        id: "CAP-8F3K2P",
        status: "COMPLETED",
        amount: { value: "149.99", currency_code: "USD" },
        supplementary_data: { related_ids: { order_id: "ORD-8F3K2P" } },
        final_capture: true,
        seller_protection: {
          status: "ELIGIBLE",
          dispute_categories: ["ITEM_NOT_RECEIVED", "UNAUTHORIZED_TRANSACTION"],
        },
        seller_receivable_breakdown: {
          gross_amount: { value: "149.99", currency_code: "USD" },
          paypal_fee: { value: "4.65", currency_code: "USD" },
          net_amount: { value: "145.34", currency_code: "USD" },
        },
        create_time: "2026-06-14T14:23:01Z",
        update_time: "2026-06-14T14:23:01Z",
      },
    },
  },
  {
    id: "WH-7CD89012345",
    type: "BILLING.SUBSCRIPTION.CREATED",
    status: "DELIVERED",
    resourceId: "I-BW452GLLEP1G",
    resourceType: "subscription",
    timestamp: "2026-06-14T13:11:45Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-06-14T13:11:46Z",
        httpStatus: 200,
        latencyMs: 234,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-7CD89012345",
      event_type: "BILLING.SUBSCRIPTION.CREATED",
      create_time: "2026-06-14T13:11:45Z",
      resource_type: "subscription",
      summary: "Subscription created",
      resource: {
        id: "I-BW452GLLEP1G",
        status: "ACTIVE",
        plan_id: "P-7K23456789",
        start_time: "2026-06-14T13:11:45Z",
        quantity: "1",
        subscriber: { email_address: "sarah.chen@email.com" },
        billing_info: {
          outstanding_balance: { currency_code: "USD", value: "0.0" },
          cycle_executions: [
            {
              tenure_type: "REGULAR",
              sequence: 1,
              cycles_completed: 0,
              cycles_remaining: 0,
              current_pricing_scheme_version: 1,
              total_cycles: 0,
            },
          ],
          next_billing_time: "2026-07-14T13:11:45Z",
          failed_payments_count: 0,
        },
      },
    },
  },
  {
    id: "WH-2EF45678901",
    type: "PAYMENT.CAPTURE.DENIED",
    status: "DELIVERED",
    resourceId: "CAP-3R7T1X",
    relatedOrderId: "ORD-3R7T1X",
    resourceType: "capture",
    timestamp: "2026-06-14T12:05:22Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-06-14T12:05:23Z",
        httpStatus: 200,
        latencyMs: 143,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-2EF45678901",
      event_type: "PAYMENT.CAPTURE.DENIED",
      create_time: "2026-06-14T12:05:22Z",
      resource_type: "capture",
      summary: "A payment capture was denied",
      resource: {
        id: "CAP-3R7T1X",
        supplementary_data: { related_ids: { order_id: "ORD-3R7T1X" } },
        status: "DECLINED",
        amount: { value: "249.00", currency_code: "USD" },
        create_time: "2026-06-14T12:05:22Z",
        update_time: "2026-06-14T12:05:22Z",
      },
    },
  },
  {
    id: "WH-9GH01234567",
    type: "BILLING.SUBSCRIPTION.CANCELLED",
    status: "FAILED",
    resourceId: "I-PA2G8N7KQ4RT",
    resourceType: "subscription",
    timestamp: "2026-06-14T11:30:11Z",
    retries: 3,
    attempts: [
      {
        timestamp: "2026-06-14T11:30:12Z",
        httpStatus: 500,
        latencyMs: 2034,
        url: "https://yourapp.com/api/webhooks/paypal-refunds",
        error: "Internal Server Error",
      },
      {
        timestamp: "2026-06-14T11:35:12Z",
        httpStatus: 500,
        latencyMs: 1876,
        url: "https://yourapp.com/api/webhooks/paypal-refunds",
        error: "Internal Server Error",
      },
      {
        timestamp: "2026-06-14T11:45:12Z",
        httpStatus: 504,
        latencyMs: 30000,
        url: "https://yourapp.com/api/webhooks/paypal-refunds",
        error: "Gateway Timeout",
      },
    ],
    payload: {
      id: "WH-9GH01234567",
      event_type: "BILLING.SUBSCRIPTION.CANCELLED",
      create_time: "2026-06-14T11:30:11Z",
      resource_type: "subscription",
      summary: "Subscription cancelled",
      resource: {
        id: "I-PA2G8N7KQ4RT",
        status: "CANCELLED",
        plan_id: "P-3M89123456",
        subscriber: { email_address: "priya.sharma@email.com" },
        status_update_time: "2026-06-14T11:30:11Z",
      },
    },
  },
  {
    id: "WH-4IJ56789012",
    type: "PAYMENT.CAPTURE.REFUNDED",
    status: "DELIVERED",
    resourceId: "CAP-5V2N8Y",
    relatedOrderId: "ORD-5V2N8Y",
    resourceType: "capture",
    timestamp: "2026-06-13T18:44:07Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-06-13T18:44:08Z",
        httpStatus: 200,
        latencyMs: 212,
        url: "https://yourapp.com/api/webhooks/paypal-refunds",
      },
    ],
    payload: {
      id: "WH-4IJ56789012",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      create_time: "2026-06-13T18:44:07Z",
      resource_type: "capture",
      summary: "A capture payment was fully refunded",
      resource: {
        id: "CAP-5V2N8Y",
        amount: { value: "89.00", currency_code: "USD" },
        status: "REFUNDED",
        supplementary_data: { related_ids: { order_id: "ORD-5V2N8Y" } },
        create_time: "2026-06-13T18:44:07Z",
        update_time: "2026-06-13T18:44:07Z",
      },
    },
  },
  {
    id: "WH-5KL67890123",
    type: "BILLING.SUBSCRIPTION.SUSPENDED",
    status: "DELIVERED",
    resourceId: "I-KX8Y7MMAJL0W",
    resourceType: "subscription",
    timestamp: "2026-06-13T10:22:33Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-06-13T10:22:34Z",
        httpStatus: 200,
        latencyMs: 178,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-5KL67890123",
      event_type: "BILLING.SUBSCRIPTION.SUSPENDED",
      create_time: "2026-06-13T10:22:33Z",
      resource_type: "subscription",
      summary: "Subscription suspended due to failed payment",
      resource: {
        id: "I-KX8Y7MMAJL0W",
        status: "SUSPENDED",
        plan_id: "P-3M89123456",
        subscriber: { email_address: "marcus.obi@email.com" },
        status_update_time: "2026-06-13T10:22:33Z",
      },
    },
  },

  // ── sarah.chen@email.com — full 5-month history ───────────────────────────

  // Jan order captured successfully
  {
    id: "WH-6MN78901234",
    type: "PAYMENT.CAPTURE.COMPLETED",
    status: "DELIVERED",
    resourceId: "CAP-7A1C4J",
    relatedOrderId: "ORD-7A1C4J",
    resourceType: "capture",
    timestamp: "2026-01-22T10:14:35Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-01-22T10:14:36Z",
        httpStatus: 200,
        latencyMs: 203,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-6MN78901234",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      create_time: "2026-01-22T10:14:35Z",
      resource_type: "capture",
      resource: {
        id: "CAP-7A1C4J",
        supplementary_data: { related_ids: { order_id: "ORD-7A1C4J" } },
        status: "COMPLETED",
        amount: { value: "49.00", currency_code: "USD" },
      },
    },
  },
  // Mar order captured successfully
  {
    id: "WH-7NO89012345",
    type: "PAYMENT.CAPTURE.COMPLETED",
    status: "DELIVERED",
    resourceId: "CAP-2R5P8M",
    relatedOrderId: "ORD-2R5P8M",
    resourceType: "capture",
    timestamp: "2026-03-08T16:42:22Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-03-08T16:42:23Z",
        httpStatus: 200,
        latencyMs: 156,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-7NO89012345",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      create_time: "2026-03-08T16:42:22Z",
      resource_type: "capture",
      resource: {
        id: "CAP-2R5P8M",
        supplementary_data: { related_ids: { order_id: "ORD-2R5P8M" } },
        status: "COMPLETED",
        amount: { value: "149.99", currency_code: "USD" },
      },
    },
  },
  // Apr order declined
  {
    id: "WH-8OP90123456",
    type: "PAYMENT.CAPTURE.DENIED",
    status: "DELIVERED",
    resourceId: "CAP-6D3K9N",
    relatedOrderId: "ORD-6D3K9N",
    resourceType: "capture",
    timestamp: "2026-04-01T09:05:46Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-04-01T09:05:47Z",
        httpStatus: 200,
        latencyMs: 189,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-8OP90123456",
      event_type: "PAYMENT.CAPTURE.DENIED",
      create_time: "2026-04-01T09:05:46Z",
      resource_type: "capture",
      resource: {
        id: "CAP-6D3K9N",
        supplementary_data: { related_ids: { order_id: "ORD-6D3K9N" } },
        status: "DECLINED",
        amount: { value: "299.00", currency_code: "USD" },
      },
    },
  },
  // May — subscription activated after she signs up
  {
    id: "WH-9PQ01234567",
    type: "BILLING.SUBSCRIPTION.ACTIVATED",
    status: "DELIVERED",
    resourceId: "I-BW452GLLEP1G",
    resourceType: "subscription",
    timestamp: "2026-05-14T09:30:05Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-05-14T09:30:06Z",
        httpStatus: 200,
        latencyMs: 141,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-9PQ01234567",
      event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      create_time: "2026-05-14T09:30:05Z",
      resource_type: "subscription",
      resource: {
        id: "I-BW452GLLEP1G",
        status: "ACTIVE",
        plan_id: "P-7K23456789",
        subscriber: { email_address: "sarah.chen@email.com" },
      },
    },
  },
  // Jun — first successful billing cycle payment. Subscription payments
  // arrive as PAYMENT.SALE.COMPLETED (a v1 sale) with the subscription id
  // in billing_agreement_id.
  {
    id: "WH-0QR12345678",
    type: "PAYMENT.SALE.COMPLETED",
    status: "DELIVERED",
    resourceId: "SALE-BW452GLLEP1G",
    resourceType: "sale",
    relatedSubscriptionId: "I-BW452GLLEP1G",
    timestamp: "2026-06-14T09:30:11Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-06-14T09:30:12Z",
        httpStatus: 200,
        latencyMs: 167,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-0QR12345678",
      event_type: "PAYMENT.SALE.COMPLETED",
      create_time: "2026-06-14T09:30:11Z",
      resource_type: "sale",
      resource: {
        id: "SALE-BW452GLLEP1G",
        state: "completed",
        amount: { total: "29.00", currency: "USD" },
        billing_agreement_id: "I-BW452GLLEP1G",
        payment_mode: "INSTANT_TRANSFER",
      },
    },
  },

  // ── elena.kozlov@email.com — two orders then upgrades to subscription ─────

  // Feb small order
  {
    id: "WH-1RS23456789",
    type: "PAYMENT.CAPTURE.COMPLETED",
    status: "DELIVERED",
    resourceId: "CAP-4F7L2Q",
    relatedOrderId: "ORD-4F7L2Q",
    resourceType: "capture",
    timestamp: "2026-02-10T11:30:25Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-02-10T11:30:26Z",
        httpStatus: 200,
        latencyMs: 214,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-1RS23456789",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      create_time: "2026-02-10T11:30:25Z",
      resource_type: "capture",
      resource: {
        id: "CAP-4F7L2Q",
        supplementary_data: { related_ids: { order_id: "ORD-4F7L2Q" } },
        status: "COMPLETED",
        amount: { value: "59.00", currency_code: "USD" },
      },
    },
  },
  // Apr order refunded
  {
    id: "WH-2ST34567890",
    type: "PAYMENT.CAPTURE.REFUNDED",
    status: "DELIVERED",
    resourceId: "CAP-8H5T3Y",
    relatedOrderId: "ORD-8H5T3Y",
    resourceType: "capture",
    timestamp: "2026-04-21T10:08:44Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-04-21T10:08:45Z",
        httpStatus: 200,
        latencyMs: 198,
        url: "https://yourapp.com/api/webhooks/paypal-refunds",
      },
    ],
    payload: {
      id: "WH-2ST34567890",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      create_time: "2026-04-21T10:08:44Z",
      resource_type: "capture",
      resource: {
        id: "CAP-8H5T3Y",
        supplementary_data: { related_ids: { order_id: "ORD-8H5T3Y" } },
        status: "REFUNDED",
        amount: { value: "199.00", currency_code: "USD" },
      },
    },
  },
  // May subscription created after two purchases
  {
    id: "WH-3TU45678901",
    type: "BILLING.SUBSCRIPTION.CREATED",
    status: "DELIVERED",
    resourceId: "I-EK2JK7MNPX41",
    resourceType: "subscription",
    timestamp: "2026-05-12T08:20:03Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-05-12T08:20:04Z",
        httpStatus: 200,
        latencyMs: 132,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-3TU45678901",
      event_type: "BILLING.SUBSCRIPTION.CREATED",
      create_time: "2026-05-12T08:20:03Z",
      resource_type: "subscription",
      resource: {
        id: "I-EK2JK7MNPX41",
        status: "ACTIVE",
        plan_id: "P-7K23456789",
        subscriber: { email_address: "elena.kozlov@email.com" },
      },
    },
  },
  // Jun order captured
  {
    id: "WH-4UV56789012",
    type: "PAYMENT.CAPTURE.COMPLETED",
    status: "DELIVERED",
    resourceId: "CAP-9K8J3W",
    relatedOrderId: "ORD-9K8J3W",
    resourceType: "capture",
    timestamp: "2026-06-12T20:05:36Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-06-12T20:05:37Z",
        httpStatus: 200,
        latencyMs: 174,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-4UV56789012",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      create_time: "2026-06-12T20:05:36Z",
      resource_type: "capture",
      resource: {
        id: "CAP-9K8J3W",
        supplementary_data: { related_ids: { order_id: "ORD-9K8J3W" } },
        status: "COMPLETED",
        amount: { value: "199.00", currency_code: "USD" },
      },
    },
  },

  // ── marcus.obi@email.com — subscription activated then payment fails ──────

  {
    id: "WH-5VW67890123",
    type: "BILLING.SUBSCRIPTION.ACTIVATED",
    status: "DELIVERED",
    resourceId: "I-KX8Y7MMAJL0W",
    resourceType: "subscription",
    timestamp: "2026-04-01T14:00:05Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-04-01T14:00:06Z",
        httpStatus: 200,
        latencyMs: 159,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-5VW67890123",
      event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      create_time: "2026-04-01T14:00:05Z",
      resource_type: "subscription",
      resource: {
        id: "I-KX8Y7MMAJL0W",
        status: "ACTIVE",
        plan_id: "P-3M89123456",
        subscriber: { email_address: "marcus.obi@email.com" },
      },
    },
  },
  {
    id: "WH-6WX78901234",
    type: "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
    status: "DELIVERED",
    resourceId: "I-KX8Y7MMAJL0W",
    resourceType: "subscription",
    timestamp: "2026-05-01T14:00:09Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-05-01T14:00:10Z",
        httpStatus: 200,
        latencyMs: 222,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-6WX78901234",
      event_type: "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
      create_time: "2026-05-01T14:00:09Z",
      resource_type: "subscription",
      resource: {
        id: "I-KX8Y7MMAJL0W",
        status: "SUSPENDED",
        plan_id: "P-3M89123456",
        subscriber: { email_address: "marcus.obi@email.com" },
        billing_info: {
          failed_payments_count: 1,
          outstanding_balance: { currency_code: "USD", value: "9.00" },
        },
      },
    },
  },

  // ── priya.sharma@email.com — activated, missed payment, cancelled ─────────

  {
    id: "WH-7XY89012345",
    type: "BILLING.SUBSCRIPTION.ACTIVATED",
    status: "DELIVERED",
    resourceId: "I-PA2G8N7KQ4RT",
    resourceType: "subscription",
    timestamp: "2026-03-10T16:00:05Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-03-10T16:00:06Z",
        httpStatus: 200,
        latencyMs: 148,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-7XY89012345",
      event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      create_time: "2026-03-10T16:00:05Z",
      resource_type: "subscription",
      resource: {
        id: "I-PA2G8N7KQ4RT",
        status: "ACTIVE",
        plan_id: "P-3M89123456",
        subscriber: { email_address: "priya.sharma@email.com" },
      },
    },
  },
  {
    id: "WH-8YZ90123456",
    type: "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
    status: "DELIVERED",
    resourceId: "I-PA2G8N7KQ4RT",
    resourceType: "subscription",
    timestamp: "2026-05-10T16:00:07Z",
    retries: 0,
    attempts: [
      {
        timestamp: "2026-05-10T16:00:08Z",
        httpStatus: 200,
        latencyMs: 193,
        url: "https://yourapp.com/api/webhooks/paypal",
      },
    ],
    payload: {
      id: "WH-8YZ90123456",
      event_type: "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
      create_time: "2026-05-10T16:00:07Z",
      resource_type: "subscription",
      resource: {
        id: "I-PA2G8N7KQ4RT",
        status: "SUSPENDED",
        plan_id: "P-3M89123456",
        subscriber: { email_address: "priya.sharma@email.com" },
        billing_info: {
          failed_payments_count: 2,
          outstanding_balance: { currency_code: "USD", value: "9.00" },
        },
      },
    },
  },
];

// ─── API Request Logs ─────────────────────────────────────────────────────────

export const mockApiLogs: ApiLog[] = [
  {
    id: "log-001",
    method: "POST",
    endpoint: "/v2/checkout/orders",
    status: 201,
    latencyMs: 234,
    timestamp: "2026-06-14T14:22:58Z",
    requestBody: {
      intent: "CAPTURE",
      purchase_units: [
        {
          amount: { currency_code: "USD", value: "149.99" },
          description: "Pro plan checkout",
        },
      ],
    },
    responseBody: {
      id: "5O190127TN364715T",
      status: "CREATED",
      links: [
        {
          href: "https://api-m.sandbox.paypal.com/v2/checkout/orders/5O190127TN364715T",
          rel: "self",
          method: "GET",
        },
        {
          href: "https://www.sandbox.paypal.com/checkoutnow?token=5O190127TN364715T",
          rel: "approve",
          method: "GET",
        },
        {
          href: "https://api-m.sandbox.paypal.com/v2/checkout/orders/5O190127TN364715T/capture",
          rel: "capture",
          method: "POST",
        },
      ],
    },
  },
  {
    id: "log-002",
    method: "POST",
    endpoint: "/v2/checkout/orders/5O190127TN364715T/capture",
    status: 201,
    latencyMs: 456,
    timestamp: "2026-06-14T14:23:01Z",
    responseBody: {
      id: "5O190127TN364715T",
      status: "COMPLETED",
      purchase_units: [
        {
          reference_id: "default",
          payments: {
            captures: [
              {
                id: "ORD-8F3K2P",
                status: "COMPLETED",
                amount: { currency_code: "USD", value: "149.99" },
              },
            ],
          },
        },
      ],
    },
  },
  {
    id: "log-003",
    method: "GET",
    endpoint: "/v1/billing/subscriptions/I-BW452GLLEP1G",
    status: 200,
    latencyMs: 123,
    timestamp: "2026-06-14T13:11:40Z",
    responseBody: {
      id: "I-BW452GLLEP1G",
      status: "ACTIVE",
      plan_id: "P-7K23456789",
      subscriber: { email_address: "sarah.chen@email.com" },
      billing_info: { next_billing_time: "2026-07-14T13:11:45Z" },
    },
  },
  {
    id: "log-004",
    method: "POST",
    endpoint: "/v2/checkout/orders/8R231234XA123456N/capture",
    status: 422,
    latencyMs: 312,
    timestamp: "2026-06-14T12:05:20Z",
    responseBody: {
      name: "UNPROCESSABLE_ENTITY",
      details: [
        {
          issue: "INSTRUMENT_DECLINED",
          description:
            "The instrument presented was either declined by the processor or bank, or it can't be used for this payment.",
        },
      ],
      message:
        "The requested action could not be performed, semantically incorrect, or failed business validation.",
      debug_id: "c9d8f1a2b3e4",
    },
    error: {
      name: "INSTRUMENT_DECLINED",
      message:
        "The instrument presented was either declined by the processor or bank.",
      plain:
        "The buyer's card or payment method was declined. This usually means insufficient funds, an expired card, or the card issuer blocking the transaction. Ask the buyer to try a different payment method or contact their bank.",
      docsUrl:
        "https://developer.paypal.com/docs/api/orders/v2/#error-INSTRUMENT_DECLINED",
    },
  },
  {
    id: "log-005",
    method: "GET",
    endpoint: "/v1/notifications/webhooks",
    status: 200,
    latencyMs: 98,
    timestamp: "2026-06-14T11:00:00Z",
    responseBody: {
      webhooks: [
        {
          id: "WH-2VB21910VR872723N",
          url: "https://yourapp.com/api/webhooks/paypal",
          event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
        },
      ],
    },
  },
  {
    id: "log-006",
    method: "POST",
    endpoint: "/v1/billing/plans",
    status: 201,
    latencyMs: 387,
    timestamp: "2026-06-13T09:00:00Z",
    requestBody: {
      product_id: "PROD-7K23456789",
      name: "Pro Monthly",
      billing_cycles: [
        {
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          tenure_type: "REGULAR",
          sequence: 1,
          total_cycles: 0,
          pricing_scheme: {
            fixed_price: { value: "29", currency_code: "USD" },
          },
        },
      ],
      payment_preferences: {
        auto_bill_outstanding: true,
        setup_fee: { value: "0", currency_code: "USD" },
        setup_fee_failure_action: "CONTINUE",
        payment_failure_threshold: 3,
      },
    },
    responseBody: {
      id: "P-7K23456789",
      status: "ACTIVE",
      name: "Pro Monthly",
      create_time: "2026-06-13T09:00:01Z",
    },
  },
  {
    id: "log-007",
    method: "POST",
    endpoint: "/v2/checkout/orders",
    status: 400,
    latencyMs: 189,
    timestamp: "2026-06-12T16:30:00Z",
    requestBody: {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "-50.00" } }],
    },
    responseBody: {
      name: "INVALID_REQUEST",
      details: [
        {
          field: "/purchase_units/@reference_id=='default'/amount/value",
          issue: "INVALID_PARAMETER_VALUE",
          description: "The value of the field 'value' is invalid.",
        },
      ],
      message:
        "Request is not well-formed, syntactically incorrect, or violates schema.",
      debug_id: "f4e3d2c1b0a9",
    },
    error: {
      name: "INVALID_PARAMETER_VALUE",
      message: "The value of the field 'value' is invalid.",
      plain:
        'The order amount you passed is invalid — amounts cannot be negative or zero. Check that your amount is a positive number formatted as a string with 2 decimal places, e.g. "49.99".',
      docsUrl:
        "https://developer.paypal.com/docs/api/orders/v2/#error-INVALID_REQUEST",
    },
  },
  {
    id: "log-008",
    method: "DELETE",
    endpoint: "/v1/notifications/webhooks/WH-OLD12345",
    status: 204,
    latencyMs: 87,
    timestamp: "2026-06-12T10:00:00Z",
    responseBody: {},
  },
];

// ─── Order Timelines ──────────────────────────────────────────────────────────

export const mockOrderTimelines: Record<string, OrderWithTimeline["timeline"]> =
  {
    "ORD-8F3K2P": [
      {
        label: "Order created",
        detail: "Intent: CAPTURE · $149.99 USD",
        timestamp: "2026-06-14T14:22:58Z",
        type: "info",
      },
      {
        label: "Payer approved",
        detail: "sarah.chen@email.com approved via PayPal",
        timestamp: "2026-06-14T14:23:00Z",
        type: "info",
      },
      {
        label: "Payment captured",
        detail: "$149.99 captured · Net after fees: $145.34",
        timestamp: "2026-06-14T14:23:01Z",
        type: "success",
      },
      {
        label: "Webhook fired",
        detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED (187ms)",
        timestamp: "2026-06-14T14:23:02Z",
        type: "webhook",
      },
    ],
    "ORD-2M9X7Q": [
      {
        label: "Order created",
        detail: "Intent: CAPTURE · $79.00 USD",
        timestamp: "2026-06-14T11:45:22Z",
        type: "info",
      },
      {
        label: "Awaiting payer approval",
        detail: "No payer action recorded yet",
        timestamp: "2026-06-14T11:45:22Z",
        type: "info",
      },
    ],
    "ORD-4P7H5T": [
      {
        label: "Order created",
        detail: "Intent: AUTHORIZE · $49.99 USD",
        timestamp: "2026-06-13T16:30:00Z",
        type: "info",
      },
      {
        label: "Payment authorized",
        detail: "Authorization held, not yet captured",
        timestamp: "2026-06-13T16:30:09Z",
        type: "info",
      },
      {
        label: "Authorization voided",
        detail: "Voided by merchant before capture",
        timestamp: "2026-06-13T16:30:11Z",
        type: "error",
      },
    ],
    "ORD-5V2N8Y": [
      {
        label: "Order created",
        detail: "Intent: CAPTURE · $89.00 USD",
        timestamp: "2026-06-12T15:40:00Z",
        type: "info",
      },
      {
        label: "Payment captured",
        detail: "$89.00 captured",
        timestamp: "2026-06-12T15:41:00Z",
        type: "success",
      },
      {
        label: "Webhook fired",
        detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED",
        timestamp: "2026-06-12T15:41:01Z",
        type: "webhook",
      },
      {
        label: "Refund issued",
        detail: "Full refund of $89.00 · Reason: Customer request",
        timestamp: "2026-06-13T18:44:07Z",
        type: "error",
      },
      {
        label: "Webhook fired",
        detail: "PAYMENT.CAPTURE.REFUNDED → DELIVERED (212ms)",
        timestamp: "2026-06-13T18:44:08Z",
        type: "webhook",
      },
    ],
    "ORD-3R7T1X": [
      {
        label: "Order created",
        detail: "Intent: CAPTURE · $249.00 USD",
        timestamp: "2026-06-11T10:17:50Z",
        type: "info",
      },
      {
        label: "Payer approved",
        detail: "amira.hassan@email.com approved via PayPal",
        timestamp: "2026-06-11T10:17:52Z",
        type: "info",
      },
      {
        label: "Capture failed",
        detail: "INSTRUMENT_DECLINED — card refused by issuer",
        timestamp: "2026-06-11T10:17:55Z",
        type: "error",
      },
      {
        label: "Webhook fired",
        detail: "PAYMENT.CAPTURE.DENIED → DELIVERED (143ms)",
        timestamp: "2026-06-11T10:17:56Z",
        type: "webhook",
      },
    ],
    "ORD-7A1C4J": [
      {
        label: "Order created",
        detail: "Intent: CAPTURE · $49.00 USD",
        timestamp: "2026-01-22T10:14:33Z",
        type: "info",
      },
      {
        label: "Payer approved",
        detail: "sarah.chen@email.com approved via PayPal",
        timestamp: "2026-01-22T10:14:34Z",
        type: "info",
      },
      {
        label: "Payment captured",
        detail: "$49.00 captured",
        timestamp: "2026-01-22T10:14:35Z",
        type: "success",
      },
      {
        label: "Webhook fired",
        detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED (203ms)",
        timestamp: "2026-01-22T10:14:36Z",
        type: "webhook",
      },
    ],
    "ORD-2R5P8M": [
      {
        label: "Order created",
        detail: "Intent: CAPTURE · $149.99 USD",
        timestamp: "2026-03-08T16:42:19Z",
        type: "info",
      },
      {
        label: "Payer approved",
        detail: "sarah.chen@email.com approved via PayPal",
        timestamp: "2026-03-08T16:42:21Z",
        type: "info",
      },
      {
        label: "Payment captured",
        detail: "$149.99 captured",
        timestamp: "2026-03-08T16:42:22Z",
        type: "success",
      },
      {
        label: "Webhook fired",
        detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED (156ms)",
        timestamp: "2026-03-08T16:42:23Z",
        type: "webhook",
      },
    ],
    "ORD-6D3K9N": [
      {
        label: "Order created",
        detail: "Intent: CAPTURE · $299.00 USD",
        timestamp: "2026-04-01T09:05:44Z",
        type: "info",
      },
      {
        label: "Payer approved",
        detail: "sarah.chen@email.com approved via PayPal",
        timestamp: "2026-04-01T09:05:45Z",
        type: "info",
      },
      {
        label: "Capture failed",
        detail: "INSTRUMENT_DECLINED — card refused by issuer",
        timestamp: "2026-04-01T09:05:46Z",
        type: "error",
      },
      {
        label: "Webhook fired",
        detail: "PAYMENT.CAPTURE.DENIED → DELIVERED (189ms)",
        timestamp: "2026-04-01T09:05:47Z",
        type: "webhook",
      },
    ],
    "ORD-4F7L2Q": [
      {
        label: "Order created",
        detail: "Intent: CAPTURE · $59.00 USD",
        timestamp: "2026-02-10T11:30:22Z",
        type: "info",
      },
      {
        label: "Payment captured",
        detail: "$59.00 captured",
        timestamp: "2026-02-10T11:30:25Z",
        type: "success",
      },
      {
        label: "Webhook fired",
        detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED (214ms)",
        timestamp: "2026-02-10T11:30:26Z",
        type: "webhook",
      },
    ],
    "ORD-8H5T3Y": [
      {
        label: "Order created",
        detail: "Intent: CAPTURE · $199.00 USD",
        timestamp: "2026-04-18T14:22:07Z",
        type: "info",
      },
      {
        label: "Payment captured",
        detail: "$199.00 captured",
        timestamp: "2026-04-18T14:22:09Z",
        type: "success",
      },
      {
        label: "Refund issued",
        detail: "Full refund of $199.00 · Customer request",
        timestamp: "2026-04-21T10:08:44Z",
        type: "error",
      },
      {
        label: "Webhook fired",
        detail: "PAYMENT.CAPTURE.REFUNDED → DELIVERED (198ms)",
        timestamp: "2026-04-21T10:08:45Z",
        type: "webhook",
      },
    ],
  };
