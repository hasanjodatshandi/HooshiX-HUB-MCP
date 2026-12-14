import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
const dummy = {
  salt: randomBytes(16).toString("hex"),
  hash: Buffer.alloc(64).toString("hex"),
};
export class PasswordHasher {
  private active = 0;
  private async hash(password: string, salt: string) {
    if (this.active >= 4) throw new Error("Identity service busy");
    this.active++;
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        scrypt(
          password,
          Buffer.from(salt, "hex"),
          64,
          { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 },
          (err, data) => (err ? reject(err) : resolve(data)),
        );
      });
    } finally {
      this.active--;
    }
  }
  async encode(password: string) {
    const salt = randomBytes(16).toString("hex");
    return { salt, hash: (await this.hash(password, salt)).toString("hex") };
  }
  async verify(password: string, encoded?: { salt: string; hash: string }) {
    const row = encoded ?? dummy;
    const actual = await this.hash(password, row.salt);
    return (
      timingSafeEqual(actual, Buffer.from(row.hash, "hex")) &&
      encoded !== undefined
    );
  }
}
