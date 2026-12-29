// The one place that says what a dollar is: $1 = 9,350 coins (₹93.50, the market rate on 2026-12-29). Every amount of
// money is shown in dollars at this rate; the app, website and panel all read it from the API.
// Amounts are stored in "paise" columns, where 1 paisa is worth exactly 1 coin, so dollars = stored amount / this.
export const COINS_PER_DOLLAR = 9350;
export const paiseToCents = (paise: number) => (paise * 100) / COINS_PER_DOLLAR;
export const centsToPaise = (cents: number) => Math.round((cents * COINS_PER_DOLLAR) / 100);
