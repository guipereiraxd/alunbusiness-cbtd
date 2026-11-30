#!/usr/bin/env python3
"""Gera as duas folhas do workshop do AI Day Caldeira — o prompt de hoje e o Cartão de Missão.

Rodar da raiz:  python3 caldeira/caldeira-repositorio/gerar-cartao.py

Produz, nesta pasta:
  qr-caldeira.svg            vetor preto — o do cartão; serve também no slide
  qr-caldeira.png            2000px, para ferramentas que não aceitam SVG
  cartao-de-missao-a4.pdf    o arquivo de impressão: duas folhas A4, sem margem de página
  cartao-de-missao-a4-1.png  prévia da folha 1 (o prompt de hoje), 2x
  cartao-de-missao-a4-2.png  prévia da folha 2 (o Cartão de Missão), 2x

O QR usa correção de erro M, não H: sem símbolo no meio, a folga de H
só serve para deixar o código mais denso. Com M e esta URL ele fica na
versão 3 (29x29 módulos, 37 com a zona de silêncio) — a 26mm impressos,
cada módulo tem 0,7mm, o que lê com folga e sobrevive a dobra e a risco
de caneta. Testado com o Vision da Apple no PDF: lê até a 72dpi.

Precisa do Google Chrome instalado e de rede (as fontes vêm do Google Fonts).
"""
import os, subprocess
import qrcode
from qrcode.constants import ERROR_CORRECT_M
from qrcode.image.svg import SvgPathFillImage
from PIL import Image

URL    = "https://alunbusiness.md/caldeira/"
AQUI   = os.path.dirname(os.path.abspath(__file__))
HTML   = os.path.join(AQUI, "cartao-de-missao.html")
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


def qr():
    q = qrcode.QRCode(error_correction=ERROR_CORRECT_M, box_size=10, border=4)
    q.add_data(URL)
    q.make(fit=True)
    return q


def gerar_qr():
    q = qr()
    q.make_image(image_factory=SvgPathFillImage).save(os.path.join(AQUI, "qr-caldeira.svg"))
    img = q.make_image(fill_color="black", back_color="white").convert("RGB")
    img.resize((2000, 2000), Image.NEAREST).save(os.path.join(AQUI, "qr-caldeira.png"))
    return q.version


def chrome(*args):
    base = [CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
            "--allow-file-access-from-files", "--virtual-time-budget=10000"]
    subprocess.run(base + list(args) + ["file://" + HTML], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == "__main__":
    v = gerar_qr()
    chrome("--no-pdf-header-footer",
           "--print-to-pdf=" + os.path.join(AQUI, "cartao-de-missao-a4.pdf"))
    # A4 a 96dpi é 794x1123. Na tela as duas folhas ficam empilhadas,
    # então a captura tem a altura das duas e é cortada ao meio.
    inteira = os.path.join(AQUI, "_previa.png")
    chrome("--window-size=794,2246", "--force-device-scale-factor=2", "--screenshot=" + inteira)
    img = Image.open(inteira)
    meio = img.height // 2
    img.crop((0, 0, img.width, meio)).save(os.path.join(AQUI, "cartao-de-missao-a4-1.png"))
    img.crop((0, meio, img.width, img.height)).save(os.path.join(AQUI, "cartao-de-missao-a4-2.png"))
    os.remove(inteira)
    print(f"QR versão {v} · PDF e prévia gerados em {AQUI}")
