/** LINE、Facebook、Instagram 等 App 內建的瀏覽器：常常不給網頁用相機（AC-UXD-07），Google 也不讓人在裡面登入。 */
export const inAppBrowser = (ua: string): boolean => /\bLine\/|FBAN|FBAV|FB_IAB|Instagram|MicroMessenger|; wv\)/i.test(ua);
