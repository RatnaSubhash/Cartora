export const STATES = [
  "Andaman and Nicobar Islands", "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chandigarh", "Chhattisgarh",
  "Dadra and Nagar Haveli and Daman and Diu", "Delhi", "Goa", "Gujarat", "Haryana", "Himachal Pradesh", "Jammu and Kashmir", "Jharkhand",
  "Karnataka", "Kerala", "Ladakh", "Lakshadweep", "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha",
  "Puducherry", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal",
] as const;

/** GST contained in an amount that already includes it. */
export const taxWithin = (amount: number, percent: number) => Math.round((amount * percent) / (100 + percent));

/** Within a state, half goes to the state (SGST) and half to the centre (CGST). Between states it is one tax (IGST). */
export function splitTax(tax: number, sellerState: string, buyerState: string) {
  if (sellerState !== buyerState) return { igst: tax, cgst: 0, sgst: 0 };
  const cgst = Math.floor(tax / 2);
  return { igst: 0, cgst, sgst: tax - cgst };
}
