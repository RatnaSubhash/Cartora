import { randomInt } from "node:crypto";

export interface Parcel {
  reference: string;
  to: { recipient: string; phone: string; line1: string; line2: string; city: string; state: string; pin: string };
}
/** A delivery company. Its booking returns the number that the parcel is followed by. */
export interface Courier {
  name: string;
  book(parcel: Parcel): Promise<string>;
}

/** Gives out numbers but delivers nothing. A real courier needs a contract, and its own class with this interface. */
export const simulatedCourier: Courier = {
  name: "Simulated Courier",
  book: async () => `SIM${String(randomInt(1e9)).padStart(9, "0")}`,
};
