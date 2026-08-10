import './style.css';

type Brick = {
  x: number;
  y: number;
  status: 0 | 1;
};

const canvas = document.getElementById('gameCanvas') as HTMLCanvasElement | null;

if (!canvas) {
  throw new Error('Game canvas not found.');
}

const ctx = canvas.getContext('2d');

if (!ctx) {
  throw new Error('2D canvas context is not available.');
}

const canvasWidth = 480;
const canvasHeight = 320;
canvas.width = canvasWidth;
canvas.height = canvasHeight;

const ballRadius = 10;
const ballStartX = canvasWidth / 2;
const ballStartY = canvasHeight - 30;
const ballStartDx = 2;
const ballStartDy = -2;

const paddleHeight = 10;
const paddleWidth = 75;
const paddleSpeed = 7;
const paddleStartX = (canvasWidth - paddleWidth) / 2;

const brickRowCount = 3;
const brickColumnCount = 5;
const brickWidth = 75;
const brickHeight = 20;
const brickPadding = 10;
const brickOffsetTop = 30;
const brickOffsetLeft = 30;
const totalBricks = brickRowCount * brickColumnCount;

const blue = '#0095DD';
const background = '#eeeeee';

let x = ballStartX;
let y = ballStartY;
let dx = ballStartDx;
let dy = ballStartDy;
let paddleX = paddleStartX;
let rightPressed = false;
let leftPressed = false;
let score = 0;
let lives = 3;
let gameEnded = false;

const bricks: Brick[][] = [];

for (let column = 0; column < brickColumnCount; column += 1) {
  bricks[column] = [];
  for (let row = 0; row < brickRowCount; row += 1) {
    bricks[column][row] = { x: 0, y: 0, status: 1 };
  }
}

function keyDownHandler(event: KeyboardEvent): void {
  if (event.key === 'Right' || event.key === 'ArrowRight') {
    rightPressed = true;
    event.preventDefault();
  } else if (event.key === 'Left' || event.key === 'ArrowLeft') {
    leftPressed = true;
    event.preventDefault();
  }
}

function keyUpHandler(event: KeyboardEvent): void {
  if (event.key === 'Right' || event.key === 'ArrowRight') {
    rightPressed = false;
    event.preventDefault();
  } else if (event.key === 'Left' || event.key === 'ArrowLeft') {
    leftPressed = false;
    event.preventDefault();
  }
}

function mouseMoveHandler(event: MouseEvent): void {
  const rect = canvas.getBoundingClientRect();
  const relativeX = event.clientX - rect.left;
  const canvasX = rect.width === 0 ? 0 : (relativeX / rect.width) * canvasWidth;

  if (canvasX > 0 && canvasX < canvasWidth) {
    paddleX = canvasX - paddleWidth / 2;
  }
}

function drawBall(): void {
  ctx.beginPath();
  ctx.arc(x, y, ballRadius, 0, Math.PI * 2);
  ctx.fillStyle = blue;
  ctx.fill();
  ctx.closePath();
}

function drawPaddle(): void {
  ctx.beginPath();
  ctx.rect(paddleX, canvasHeight - paddleHeight, paddleWidth, paddleHeight);
  ctx.fillStyle = blue;
  ctx.fill();
  ctx.closePath();
}

function drawBricks(): void {
  for (let column = 0; column < brickColumnCount; column += 1) {
    for (let row = 0; row < brickRowCount; row += 1) {
      const brick = bricks[column][row];
      if (brick.status === 1) {
        const brickX = column * (brickWidth + brickPadding) + brickOffsetLeft;
        const brickY = row * (brickHeight + brickPadding) + brickOffsetTop;
        brick.x = brickX;
        brick.y = brickY;

        ctx.beginPath();
        ctx.rect(brickX, brickY, brickWidth, brickHeight);
        ctx.fillStyle = blue;
        ctx.fill();
        ctx.closePath();
      }
    }
  }
}

function drawScore(): void {
  ctx.font = '16px Arial';
  ctx.fillStyle = blue;
  ctx.fillText(`Score: ${score}`, 8, 20);
}

function drawLives(): void {
  ctx.font = '16px Arial';
  ctx.fillStyle = blue;
  ctx.fillText(`Lives: ${lives}`, canvasWidth - 65, 20);
}

function endGame(message: string): void {
  if (gameEnded) {
    return;
  }

  gameEnded = true;
  window.alert(message);
  window.location.reload();
}

function collisionDetection(): void {
  for (let column = 0; column < brickColumnCount; column += 1) {
    for (let row = 0; row < brickRowCount; row += 1) {
      const brick = bricks[column][row];

      if (brick.status === 1) {
        if (x > brick.x && x < brick.x + brickWidth && y > brick.y && y < brick.y + brickHeight) {
          dy = -dy;
          brick.status = 0;
          score += 1;

          if (score === totalBricks) {
            endGame('YOU WIN, CONGRATULATIONS!');
          }
        }
      }
    }
  }
}

function resetAfterMiss(): void {
  x = ballStartX;
  y = ballStartY;
  dx = ballStartDx;
  dy = ballStartDy;
  paddleX = paddleStartX;
}

function draw(): void {
  if (gameEnded) {
    return;
  }

  collisionDetection();

  ctx.clearRect(0, 0, canvasWidth, canvasHeight);
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  drawBricks();
  drawBall();
  drawPaddle();
  drawScore();
  drawLives();

  if (x + dx > canvasWidth - ballRadius || x + dx < ballRadius) {
    dx = -dx;
  }

  if (y + dy < ballRadius) {
    dy = -dy;
  } else if (y + dy > canvasHeight - ballRadius) {
    if (x > paddleX && x < paddleX + paddleWidth) {
      dy = -Math.abs(dy);
    } else {
      lives -= 1;

      if (lives <= 0) {
        drawLives();
        endGame('GAME OVER');
        return;
      }

      resetAfterMiss();
    }
  }

  if (rightPressed && paddleX < canvasWidth - paddleWidth) {
    paddleX += paddleSpeed;
  } else if (leftPressed && paddleX > 0) {
    paddleX -= paddleSpeed;
  }

  x += dx;
  y += dy;

  window.requestAnimationFrame(draw);
}

document.addEventListener('keydown', keyDownHandler, false);
document.addEventListener('keyup', keyUpHandler, false);
document.addEventListener('mousemove', mouseMoveHandler, false);

window.requestAnimationFrame(draw);
