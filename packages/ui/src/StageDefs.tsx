/** 印章邊緣的毛邊（摸彩券的「得獎」章）。自己畫的濾鏡，不是圖檔。舞台與後台的預覽都要放一份，樣式才找得到。 */
export function StageDefs() {
  return (
    <svg className="stage-defs" aria-hidden="true" focusable="false">
      <filter id="stage-rough"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" result="n" /><feDisplacementMap in="SourceGraphic" in2="n" scale="2.2" /></filter>
    </svg>
  );
}
