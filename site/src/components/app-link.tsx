import type { ComponentProps } from "react";
import NextLink from "next/link";

// Next loads every visible link's page in the background, and each one is a billed request and a server render.
export default function Link(props: ComponentProps<typeof NextLink>) {
  return <NextLink prefetch={false} {...props} />;
}
