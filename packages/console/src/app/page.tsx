import { redirect } from "next/navigation";

// Commandant opens on the flight page.
export default function Home() {
	redirect("/flight");
}
