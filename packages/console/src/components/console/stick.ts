"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";

/** Keep a scrolling list pinned to its newest line while the reader is at the bottom; leave it alone otherwise. */
export function useStickToBottom(ref: RefObject<HTMLElement | null>, dep: unknown) {
	const atBottom = useRef(true);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const onScroll = () => { atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; };
		el.addEventListener("scroll", onScroll);
		return () => el.removeEventListener("scroll", onScroll);
	}, [ref]);
	useLayoutEffect(() => {
		const el = ref.current;
		if (el && atBottom.current) el.scrollTop = el.scrollHeight;
	}, [ref, dep]);
}
