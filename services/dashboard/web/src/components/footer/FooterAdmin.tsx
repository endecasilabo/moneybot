import { Flex, Text, useColorModeValue } from '@chakra-ui/react';

export default function Footer() {
	const textColor = useColorModeValue('gray.400', 'white');
	return (
		<Flex justifyContent='center' px='30px' pb='30px'>
			<Text color={textColor}>moneybot. UI based on Horizon UI (MIT).</Text>
		</Flex>
	);
}
