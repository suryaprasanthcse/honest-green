import process from "node:process";
import { setInterval } from "node:timers";

if (process.argv[2] === "resume") {
  process.stdout.write("resume\n");
} else {
  let signals = 0;
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      process.stdout.write(`${signal}\n`);
      if (++signals === 2) process.exit(Number(process.env.STAND_IN_CODE));
    });
  }
  process.stdout.write(`child ${process.pid}\nrun\n`);
  setInterval(() => {}, 1000);
}
