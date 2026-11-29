export async function pickEnum(trigger, value) {
  await trigger.click();
  await trigger.locator('..').locator('[role="option"][data-value=' + JSON.stringify(value) + ']').click();
}
