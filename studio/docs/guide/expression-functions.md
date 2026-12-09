# Expression functions

Every function you can call inside `${ }`, with what it takes, what it gives
back, and an example. For how expressions are written, see
[Expressions](expressions.md).

A `?` after an argument means you may leave it out. `...` before the last
argument means you may give it any number of times. Each example shows the
expression and the value it gives, written as JSON, so text is in double quotes.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
### `and`

```text
and(condition: boolean, condition: boolean, ...condition: boolean) → boolean
```

True when every condition is true; stops at the first false one.

- `${and(true, false)}` → `false`

### `or`

```text
or(condition: boolean, condition: boolean, ...condition: boolean) → boolean
```

True when any condition is true; stops at the first true one.

- `${or(false, true)}` → `true`

### `if`

```text
if(condition: boolean, whenTrue: any, whenFalse: any) → any
```

Returns the second value when the condition is true, otherwise the third; only the chosen one is evaluated.

- `${if(greater(5, 3), 'big', 'small')}` → `"big"`

### `not`

```text
not(condition: boolean) → boolean
```

Turns true into false and false into true.

- `${not(false)}` → `true`

### `equals`

```text
equals(left: any, right: any) → boolean
```

True when two values are the same, comparing arrays and objects by content and never converting types.

- `${equals('a', 'a')}` → `true`
- `${equals(1, '1')}` → `false`

### `greater`

```text
greater(left: any, right: any) → boolean
```

True when the first value is greater than the second; compare two numbers or two strings.

- `${greater(10, 2)}` → `true`

### `greaterOrEquals`

```text
greaterOrEquals(left: any, right: any) → boolean
```

True when the first value is greater than or equal to the second.

- `${greaterOrEquals(2, 2)}` → `true`

### `less`

```text
less(left: any, right: any) → boolean
```

True when the first value is less than the second; compare two numbers or two strings.

- `${less('apple', 'banana')}` → `true`

### `lessOrEquals`

```text
lessOrEquals(left: any, right: any) → boolean
```

True when the first value is less than or equal to the second.

- `${lessOrEquals(3, 2)}` → `false`

### `default`

```text
default(value: any, fallback: any) → any
```

Returns the value, or the fallback when it is missing, null, empty text or false, such as a skipped output.

- `${default('', 'none')}` → `"none"`
- `${default('set', 'none')}` → `"set"`

### `concat`

```text
concat(value: any, ...value: any) → string
```

Joins values into one piece of text, converting each to text first.

- `${concat('order-', 42)}` → `"order-42"`

### `substring`

```text
substring(text: string, start: number, length?: number) → string
```

Takes part of a string from a zero-based start position, optionally limited to a number of characters.

- `${substring('pipeline', 4)}` → `"line"`
- `${substring('pipeline', 0, 4)}` → `"pipe"`

### `replace`

```text
replace(text: string, find: string, replaceWith: string) → string
```

Replaces every occurrence of one piece of text with another, matching case exactly.

- `${replace('a-b-c', '-', '/')}` → `"a/b/c"`

### `split`

```text
split(text: string, separator: string) → array
```

Splits a string into an array at each separator.

- `${split('a,b,c', ',')}` → `["a","b","c"]`

### `trim`

```text
trim(text: string) → string
```

Removes whitespace from both ends of a string.

- `${trim('  hello  ')}` → `"hello"`

### `toLower`

```text
toLower(text: string) → string
```

Converts a string to lower case.

- `${toLower('Hello')}` → `"hello"`

### `toUpper`

```text
toUpper(text: string) → string
```

Converts a string to upper case.

- `${toUpper('hello')}` → `"HELLO"`

### `startsWith`

```text
startsWith(text: string, prefix: string) → boolean
```

True when a string begins with the given text, matching case exactly.

- `${startsWith('report.csv', 'report')}` → `true`
- `${startsWith('Report', 'report')}` → `false`

### `endsWith`

```text
endsWith(text: string, suffix: string) → boolean
```

True when a string ends with the given text, matching case exactly.

- `${endsWith('report.csv', '.csv')}` → `true`

### `indexOf`

```text
indexOf(text: string, search: string) → number
```

Returns the zero-based position of the first match in a string, or -1 when there is none.

- `${indexOf('banana', 'an')}` → `1`
- `${indexOf('banana', 'x')}` → `-1`

### `lastIndexOf`

```text
lastIndexOf(text: string, search: string) → number
```

Returns the zero-based position of the last match in a string, or -1 when there is none.

- `${lastIndexOf('banana', 'an')}` → `3`

### `slug`

```text
slug(value: any) → string
```

Turns a value into lower-case ASCII letters, digits and dashes for file names and ids; empty text becomes x.

- `${slug('Q3 Sales Report!')}` → `"q3-sales-report"`

### `length`

```text
length(value: any) → number
```

Counts the characters in a string or the items in an array.

- `${length('hello')}` → `5`
- `${length(createArray(1, 2, 3))}` → `3`

### `empty`

```text
empty(value: any) → boolean
```

True when a string or an array has nothing in it.

- `${empty('')}` → `true`

### `contains`

```text
contains(collection: any, value: any) → boolean
```

True when a string contains the given text, or an array contains the given item.

- `${contains('hello world', 'world')}` → `true`
- `${contains(createArray(1, 2), 3)}` → `false`

### `first`

```text
first(collection: any) → any
```

Returns the first item of an array or the first character of a string, or null when empty.

- `${first(createArray('a', 'b'))}` → `"a"`

### `last`

```text
last(collection: any) → any
```

Returns the last item of an array or the last character of a string, or null when empty.

- `${last(createArray('a', 'b'))}` → `"b"`

### `take`

```text
take(array: array, count: number) → array
```

Returns the first given number of items from an array.

- `${take(createArray(1, 2, 3), 2)}` → `[1,2]`

### `skip`

```text
skip(array: array, count: number) → array
```

Returns an array without its first given number of items.

- `${skip(createArray(1, 2, 3), 2)}` → `[3]`

### `join`

```text
join(array: array, separator: string) → string
```

Joins an array's items into one string with a separator between them.

- `${join(createArray('a', 'b', 'c'), ', ')}` → `"a, b, c"`

### `intersection`

```text
intersection(array: array, array: array, ...array: array) → array
```

Returns the items of the first array that also appear in every other array, in their original order.

- `${intersection(createArray(1, 2, 3), createArray(2, 3, 4))}` → `[2,3]`

### `union`

```text
union(array: array, array: array, ...array: array) → array
```

Merges arrays into one, keeping each distinct item once.

- `${union(createArray(1, 2), createArray(2, 3))}` → `[1,2,3]`

### `createArray`

```text
createArray(item: any, ...item: any) → array
```

Builds an array from the values given.

- `${createArray('a', 'b')}` → `["a","b"]`

### `range`

```text
range(start: number, count: number) → array
```

Builds an array of numbers counting up by one from a start value, with the given count.

- `${range(1, 3)}` → `[1,2,3]`

### `filter`

```text
filter(array: array, condition: boolean) → array
```

Keeps the items of an array for which the condition is true; write item for each one.

- `${filter(createArray(1, 5, 10), greater(item, 3))}` → `[5,10]`

### `map`

```text
map(array: array, expression: any) → array
```

Builds a new array by working out an expression for each item; write item for each one.

- `${map(createArray(1, 2), mul(item, 10))}` → `[10,20]`

### `count`

```text
count(array: array, condition?: boolean) → number
```

Counts the items in an array, or only those for which an optional condition on item is true.

- `${count(createArray(1, 2, 3))}` → `3`
- `${count(createArray(1, 2, 3), greater(item, 1))}` → `2`

### `sum`

```text
sum(numbers: array) → number
```

Adds up an array of numbers.

- `${sum(createArray(1, 2, 3))}` → `6`

### `avg`

```text
avg(numbers: array) → number
```

Returns the average of an array of numbers; an empty array is an error.

- `${avg(createArray(2, 4))}` → `3`

### `string`

```text
string(value: any) → string
```

Converts a value to text; arrays and objects become JSON and null becomes empty text.

- `${string(42)}` → `"42"`
- `${string(createArray(1, 2))}` → `"[1,2]"`

### `int`

```text
int(value: any) → number
```

Converts a whole-number string, or a number, to an integer, dropping any fraction.

- `${int('42')}` → `42`

### `float`

```text
float(value: any) → number
```

Converts a numeric string, or a number, to a number that may have a fraction.

- `${float('2.5')}` → `2.5`

### `bool`

```text
bool(value: any) → boolean
```

Converts the text 'true' or 'false', or a number, to a boolean; zero is false.

- `${bool('true')}` → `true`
- `${bool(0)}` → `false`

### `array`

```text
array(value: any) → array
```

Wraps a single value in an array; an array is returned unchanged.

- `${array('a')}` → `["a"]`

### `json`

```text
json(value: any) → any
```

Parses JSON text into the value it holds; any other value is returned unchanged.

- `${json('{"id": 7}')}` → `{"id":7}`

### `coalesce`

```text
coalesce(value: any, ...value: any) → any
```

Returns the first value that is not null, or null when every value is.

- `${coalesce(json('null'), 'fallback')}` → `"fallback"`

### `encodeUriComponent`

```text
encodeUriComponent(text: string) → string
```

Encodes text for safe use inside a URL, such as a query-string value.

- `${encodeUriComponent('a b&c')}` → `"a%20b%26c"`

### `decodeUriComponent`

```text
decodeUriComponent(text: string) → string
```

Decodes URL-encoded text back to what it stood for.

- `${decodeUriComponent('a%20b')}` → `"a b"`

### `base64`

```text
base64(text: string) → string
```

Encodes text as Base64.

- `${base64('hi')}` → `"aGk="`

### `base64ToString`

```text
base64ToString(encoded: string) → string
```

Decodes Base64 back into the text it encodes.

- `${base64ToString('aGk=')}` → `"hi"`

### `add`

```text
add(left: number, right: number) → number
```

Adds two numbers.

- `${add(2, 3)}` → `5`

### `sub`

```text
sub(left: number, right: number) → number
```

Subtracts the second number from the first.

- `${sub(10, 4)}` → `6`

### `mul`

```text
mul(left: number, right: number) → number
```

Multiplies two numbers.

- `${mul(6, 7)}` → `42`

### `div`

```text
div(dividend: number, divisor: number) → number
```

Divides the first number by the second; dividing by zero is an error.

- `${div(10, 4)}` → `2.5`

### `mod`

```text
mod(dividend: number, divisor: number) → number
```

Returns the remainder after dividing the first number by the second.

- `${mod(10, 3)}` → `1`

### `min`

```text
min(number: number, ...number: number) → number
```

Returns the smallest of the numbers given.

- `${min(4, 1, 7)}` → `1`

### `max`

```text
max(number: number, ...number: number) → number
```

Returns the largest of the numbers given.

- `${max(4, 1, 7)}` → `7`

### `formatDateTime`

```text
formatDateTime(timestamp: string, format: string) → string
```

Formats a timestamp in UTC with the tokens yyyy, MM, dd, HH, mm, ss and fff.

- `${formatDateTime('2026-03-05T14:30:00Z', 'yyyy-MM-dd')}` → `"2026-03-05"`

### `addDays`

```text
addDays(timestamp: string, days: number) → string
```

Adds a whole number of days to a timestamp; a negative number goes back.

- `${addDays('2026-03-05T00:00:00Z', 1)}` → `"2026-03-06T00:00:00.000Z"`

### `addHours`

```text
addHours(timestamp: string, hours: number) → string
```

Adds a whole number of hours to a timestamp; a negative number goes back.

- `${addHours('2026-03-05T00:00:00Z', -2)}` → `"2026-03-04T22:00:00.000Z"`

### `addMinutes`

```text
addMinutes(timestamp: string, minutes: number) → string
```

Adds a whole number of minutes to a timestamp; a negative number goes back.

- `${addMinutes('2026-03-05T00:00:00Z', 90)}` → `"2026-03-05T01:30:00.000Z"`

### `addSeconds`

```text
addSeconds(timestamp: string, seconds: number) → string
```

Adds a whole number of seconds to a timestamp; a negative number goes back.

- `${addSeconds('2026-03-05T00:00:00Z', 30)}` → `"2026-03-05T00:00:30.000Z"`

### `addToTime`

```text
addToTime(timestamp: string, interval: number, unit: string) → string
```

Adds a whole number of Second, Minute, Hour, Day, Week, Month or Year (case-sensitive) to a timestamp.

- `${addToTime('2026-01-31T00:00:00Z', 1, 'Month')}` → `"2026-02-28T00:00:00.000Z"`

### `subtractFromTime`

```text
subtractFromTime(timestamp: string, interval: number, unit: string) → string
```

Subtracts a whole number of Second, Minute, Hour, Day, Week, Month or Year from a timestamp.

- `${subtractFromTime('2026-03-05T00:00:00Z', 1, 'Week')}` → `"2026-02-26T00:00:00.000Z"`

### `startOfDay`

```text
startOfDay(timestamp: string) → string
```

Moves a timestamp back to midnight UTC on the same day.

- `${startOfDay('2026-03-05T14:30:00Z')}` → `"2026-03-05T00:00:00.000Z"`

### `startOfHour`

```text
startOfHour(timestamp: string) → string
```

Moves a timestamp back to the start of its hour.

- `${startOfHour('2026-03-05T14:30:00Z')}` → `"2026-03-05T14:00:00.000Z"`

### `startOfMonth`

```text
startOfMonth(timestamp: string) → string
```

Moves a timestamp back to midnight UTC on the first day of its month.

- `${startOfMonth('2026-03-05T14:30:00Z')}` → `"2026-03-01T00:00:00.000Z"`

### `dayOfWeek`

```text
dayOfWeek(timestamp: string) → number
```

Returns the day of the week in UTC, from 0 for Sunday to 6 for Saturday.

- `${dayOfWeek('2026-03-05T00:00:00Z')}` → `4`

### `utcNow`

```text
utcNow() → string
```

Returns the UTC time stamped at this activity's first dispatch; a retry and a replay keep it.

- `${utcNow()}` → `"2026-03-05T10:00:00.000Z"`

### `dayOfMonth`

```text
dayOfMonth(timestamp: string) → number
```

Returns the day of the month in UTC, from 1 to 31.

- `${dayOfMonth('2026-03-05T00:00:00Z')}` → `5`
<!-- generated:end -->
