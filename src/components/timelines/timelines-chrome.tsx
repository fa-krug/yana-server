"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

import { buttonVariants } from "@/components/ui/button";

/** The `/timelines` header. No search: the list is always shown whole (see `listTimelines()`). */
export function TimelinesChrome() {
  const t = useTranslations("timelines");

  return (
    <div className="flex justify-end">
      <Link href="/timelines/new" className={buttonVariants()}>
        {t("new")}
      </Link>
    </div>
  );
}
