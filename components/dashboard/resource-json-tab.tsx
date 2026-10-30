import { getResourceJson, type ResourceRead } from "@/lib/resource-json";
import { AnswerSourceLine } from "@/components/dashboard/answer-source-line";
import { ResourceJsonPanel } from "@/components/ui/resource-json-panel";

/**
 * An object page's Resource JSON tab: the resource as the developer's app
 * receives it, read through lib/resource-json.ts and shown in the shared
 * ResourceJsonPanel. The subscription, payment, invoice and payout pages
 * render this one component (#1218, #1223), so the source line and both
 * empty states read the same on each.
 *
 * The read says which call answers it and what the resource is called, so
 * the JSON is named for it ("Order JSON", "Payout batch JSON").
 */
export async function ResourceJsonTab({
  read,
  id,
  offline,
}: {
  read: ResourceRead;
  id: string;
  offline: boolean;
}) {
  const resource = await getResourceJson(read, id);
  return (
    <ResourceJsonPanel
      title={`${read.noun.charAt(0).toUpperCase()}${read.noun.slice(1)}`}
      operation={read.operation}
      json={resource.text}
      source={
        resource.source.kind === "none" ? (
          offline ? (
            "The emulator has no answer for this id yet."
          ) : (
            "Nothing recorded yet."
          )
        ) : (
          <AnswerSourceLine
            source={resource.source}
            operation={read.operation}
          />
        )
      }
      empty={
        offline
          ? {
              message: `The emulator does not hold this ${read.noun} yet, so it would answer 404.`,
              hint: "Load sample data in Settings to store the samples, then reload.",
            }
          : {
              message: `No read of this ${read.noun} is recorded yet.`,
              hint: `Call ${read.operation} through the recording proxy and its answer shows here. PayPal Emulator does not call PayPal to draw this page.`,
            }
      }
    />
  );
}
