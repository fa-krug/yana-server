"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** A timeline needs a tag, so with none at all this is the step before creating one. */
export function NeedsTags() {
  const t = useTranslations("timelines.needsTags");

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t("description")}</p>
      <Link
        href="/tags/new"
        className={cn(buttonVariants({ variant: "outline" }), "text-foreground")}
      >
        {t("create")}
      </Link>
    </div>
  );
}
