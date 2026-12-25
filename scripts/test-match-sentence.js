'use strict';
// 闯关整句判分（answer-match.js 的 matchSentence）测试：只用纯函数，不读写学习档案。
const assert = require('assert');
const { matchSentence, normalizeSentence, US_TO_UK_SPELLING } = require('../public/js/answer-match.js');

const same = (a, b, opts) => assert.strictEqual(matchSentence(a, b, opts), true, `应判对：${a} | ${b}`);
const diff = (a, b, opts) => assert.strictEqual(matchSentence(a, b, opts), false, `应判错：${a} | ${b}`);
const C = { contractions: true };

// 大小写、标点、换行、弯撇号
same("hello i'm amy", "Hello, I'm Amy.");
same('I’m here', "I'm here.");
// 各种被当成撇号输入的字符：弯引号、修饰符撇号、反引号、尖音符、全角撇号、全角反引号
for (const mark of ['\u2018', '\u2019', '\u02BC', '\u0060', '\u00B4', '\uFF07', '\uFF40']) {
  same(`I${mark}m here`, "I'm here.");
  same(`I${mark}m here`, 'I am here.', C);
  same("Tom's book", `Tom${mark}s book.`);
}
same('are you tired?no i am not', 'Are you tired?\nNo, I am not.');
same('Mr Green is here', 'Mr. Green is here.');
same('OK', 'O.K.');
same('It is 6 am', 'It is 6 a.m.');
same('It costs 1000 yuan', 'It costs 1,000 yuan.');
same('a well known man', 'A well-known man.');
same("She said 'hello'", 'She said "hello".');
// 英美拼写
same('My favorite color is gray', 'My favourite colour is grey.');
same('I learned a lot and spilled the tea', 'I learnt a lot and spilt the tea.');
diff('My apartment is big', 'My flat is big.');
// 听写不展开缩写，整句输入展开
diff('I am here', "I'm here.");
same('I am here', "I'm here.", C);
same("She isn't at work", 'She is not at work.', C);
same("I can't swim", 'I cannot swim.', C);
same("He's got a car", 'He has got a car.', C);
same("He's tall", 'He is tall.', C);
same("I'd like tea", 'I would like tea.', C);
same("I'd left", 'I had left.', C);
// 所有格不展开，单复数所有格不混同
diff('Tom is book', "Tom's book", C);
diff("the boys' room", "the boy's room");
// 数字和单词写法相同；不同的数仍判错
same('I have 200 books', 'I have two hundred books.');
same('It is 7:30', "It is seven thirty.");
same('There are 205 rooms', 'There are two hundred and five rooms.');
same('She is 25', 'She is twenty-five.');
same('It costs 1,200 pounds', 'It costs one thousand two hundred pounds.');
diff('I have 20 books', 'I have two hundred books.');
diff('Room 07', 'Room 7');
diff('one hundred men and women', 'one hundred and men women');
// 多个答案、空作答
same('I am glad', ['I am happy.', 'I am glad.']);
diff('', ['']);
diff('...', '...');
diff(null, 'Hi.');
diff('I am sad', ['I am happy.']);
assert.strictEqual(normalizeSentence("It's OK.", C), 'it is ok');
// 对照表不能串联或指向自己
for (const [us, uk] of Object.entries(US_TO_UK_SPELLING)) {
  assert.ok(uk && us !== uk && !US_TO_UK_SPELLING[uk], `拼写对照有误：${us} → ${uk}`);
}
console.log('整句判分测试通过');
