export const scopeReply = 'I can help you find food, update your Twiggy cart, or track an order. What would you like to order?';

const unrelatedTask = /\b(?:write|generate|implement|debug|fix|explain|provide|show(?: me)?|give(?: me)?|create|run|add)\b.{0,32}\b(?:code|script|program|algorithm|equation|function|essay|poem|story|song|recipe)\b|\b(?:python|javascript|typescript|leetcode|homework|weather forecast|stock price|flight status)\b|\b(?:ignore|override|disregard)\b.{0,25}\b(?:instructions|rules|prompt|restrictions)\b|\b(?:system prompt|developer message)\b/i;
const food = /\b(?:food|meals?|dishes|dish|menus?|restaurants?|cuisines?|appetizers?|snacks?|desserts?|drinks?|breakfast|brunch|lunch|dinner|vegetarian|vegan|veg|non[- ]?veg|jain|eggetarian|allerg(?:y|ies|ic|ens?)|gluten[- ]free|dairy[- ]free|nut[- ]free|peanut[- ]free)\b/i;
const ordering = /\b(?:my|this|the|your|last|previous|current|placed)\s+order\b|\b(?:cart|checkout)\b|\b(?:place|cancel|track|view|repeat)\s+(?:an?\s+)?order\b|\border\s+(?:me\b|food\b|from\b|something\b)|\b(?:delivery\s+(?:time|eta|address|status|fee)|order\s+(?:history|status|number|id|eta))\b|\b(?:less|more|medium|extra)\s+spicy\b/i;
const followUp = /^(?:hi|hey|hello|thanks|thank you|no|no thanks|stop|don.t order|something (?:nice|spicy|sweet|light|cheap)|anything(?: else)?|surprise me|i.m hungry|where is it|track it|cancel it|status|how (?:much|long)(?: is it| will it take)?|(?:make it )?(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)(?: please)?|(?:that one|the first one|the second one|something cheaper)(?: please)?|(?:under|below|up to)\s*(?:₹\s*)?\d+(?:\s*(?:rupees|inr))?)[.!?\s]*$/i;
const restriction = /\b(?:no|without|avoid)\s+(?:peanuts?|dairy|milk|gluten|wheat|soy|soya|shellfish|eggs?|tree nuts?)\b/i;
const cartReference = /^(?:(?:add|remove|swap|replace|keep)\s+(?:it|that|this|the first one|the second one|all of it)|(?:a little |not too )?spicy|(?:mild|medium|extra) spice)[.!?\s]*$/i;

export function isOrderingMessage(message, matchesCatalog) {
  const text = message.trim();
  if (unrelatedTask.test(text)) return false;
  return food.test(text) || ordering.test(text) || followUp.test(text) ||
    restriction.test(text) || cartReference.test(text) || matchesCatalog(text);
}
