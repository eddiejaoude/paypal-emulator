import { verifyWebhookDelivery } from "@/lib/paypal";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  let event: unknown;

  try {
    event = JSON.parse(rawBody) as unknown;
  } catch {
    return Response.json(
      { message: "The webhook body is not valid JSON." },
      { status: 400 },
    );
  }

  const verification = await verifyWebhookDelivery({
    event,
    headers: request.headers,
  });

  if (!verification.ok) {
    return Response.json({ message: verification.message }, { status: 401 });
  }

  return new Response(null, { status: 204 });
}
