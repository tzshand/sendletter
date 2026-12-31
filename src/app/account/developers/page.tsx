import { redirect } from "next/navigation";

// "Developers" is now the API tab. Old links and bookmarks land here.
export default function DevelopersRedirect() {
  redirect("/account/api");
}
