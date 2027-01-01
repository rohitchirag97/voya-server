// Designed web pages a notice's home banner can open instead of its text. Key: notices.page, picked in the admin panel.
export const NOTICE_PAGES = { salary: "/games/salary/" } as const;
export type NoticePage = keyof typeof NOTICE_PAGES;
