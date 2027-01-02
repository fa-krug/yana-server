"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { ConfirmDestructive } from "@/components/crud/confirm-destructive";
import { Button } from "@/components/ui/button";
import { deleteTimelines } from "@/lib/timelines/actions";
import { attempt } from "@/lib/timelines/result";

/** The destructive action at the bottom of `/timelines/[id]`. */
export function DeleteTimelineSection({ timeline }: { timeline: { id: number; name: string } }) {
  const t = useTranslations("timelines");
  const router = useRouter();
  const { id, name } = timeline;

  /** `true` only on success: anything else keeps the dialog open. */
  async function remove(): Promise<boolean> {
    const result = await attempt(() => deleteTimelines([id]));
    if (!result.ok) {
      toast.error(t(result.errorKey ?? "deleteFailed"));
      return false;
    }

    if (result.deleted === 0) toast.info(t("deletedNone"));
    else toast.success(t("deleted", { count: result.deleted }));

    // `replace`: Back must not return to a timeline that no longer exists.
    router.replace("/timelines");
    return true;
  }

  return (
    <div className="max-w-md border-t pt-8">
      <ConfirmDestructive
        trigger={
          <Button variant="destructive" className="w-full sm:w-auto">
            {t("deleteAction")}
          </Button>
        }
        title={t("deleteTitle", { name })}
        description={t("deleteDescription", { name })}
        confirmLabel={t("deleteConfirm")}
        onConfirm={remove}
      />
    </div>
  );
}
