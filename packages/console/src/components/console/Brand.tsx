import { Shield } from "lucide-react";

import styles from "./console.module.css";

/** The shield and wordmark, on the black page above the Scripts panel (never inside a panel). */
export function Brand() {
	return (
		<div className={styles.brand}>
			<Shield width={20} height={20} color="#f2f2f2" strokeWidth={2} aria-hidden="true" />
			<span className={styles.wordmark}>Commandant</span>
		</div>
	);
}
