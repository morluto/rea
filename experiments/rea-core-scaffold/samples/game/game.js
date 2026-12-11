const canvas = document.querySelector('canvas');
const ctx = canvas.getContext('2d');
let x = 24;
function gameLoop() { ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.fillRect(x, 28, 20, 20); requestAnimationFrame(gameLoop); }
window.addEventListener('keydown', (event) => { if (event.key === 'ArrowRight') x += 4; if (event.key === 'ArrowLeft') x -= 4; });
gameLoop();
