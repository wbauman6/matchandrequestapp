import { authenticate } from "../shopify.server";

// Old bookmarks use Shopify's embedded-safe redirect; Review no longer writes.
export const loader = async ({ request }) => {
  const { redirect } = await authenticate.admin(request);
  return redirect("/app/matches");
};
