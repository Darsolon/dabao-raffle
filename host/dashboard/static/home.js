// Home: ask the server whether the box is connected.
const TEXT = {
  ok: "Box connected. Every draw is signed by",
  busy: "The box is busy with a draw. Its address is",
  unknown: "A different box is connected! Not the one in docs/box.json:",
  offline: "Box not connected. Its address is",
};

async function check() {
  try {
    const box = await (await fetch("/api/box")).json();
    document.getElementById("box-dot").className = `dot ${box.status}`;
    document.getElementById("box-status").textContent = box.address ? TEXT[box.status] : box.error;
    document.getElementById("box-address").textContent = box.address ?? "";
    document.getElementById("box").title = box.error ?? "";
  } catch {
    document.getElementById("box-status").textContent = "The dashboard server doesn't answer.";
  }
}

check();
setInterval(check, 5000);
