/**
 * Общий такт бесконечных анимаций (индикаторы загрузки, пульс), ядра и плагинов.
 *
 * Композитинг WebKit выключен, и каждый шаг анимации стоит перерисовки страницы и окна.
 * Индикаторы, появившиеся в разное время, шагают вразнобой: шесть штук при `steps(8)` дают
 * до 48 перерисовок в секунду вместо 8. Начало каждой бесконечной анимации сдвигается на
 * ноль шкалы документа, и шаги всех совпадают: число перерисовок не зависит от числа
 * индикаторов. Конечные анимации (появление, исчезновение) не трогаем.
 */

function align(animation: Animation) {
  if (animation.effect?.getTiming().iterations === Infinity && animation.startTime !== 0) animation.startTime = 0;
}

export function startAnimationClock() {
  document.addEventListener(
    "animationstart",
    (e) => {
      if (!(e.target instanceof Element)) return;
      for (const a of e.target.getAnimations()) {
        if (a instanceof CSSAnimation && a.animationName === e.animationName) align(a);
      }
    },
    true,
  );
  for (const a of document.getAnimations()) align(a);
}
