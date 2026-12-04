// Chakra imports
import { Box, Text, useColorModeValue } from '@chakra-ui/react';
// Custom components
import Card from 'components/card/Card';

export default function MainDashboard() {
	const textColor = useColorModeValue('secondaryGray.900', 'white');
	const subtle = useColorModeValue('secondaryGray.600', 'secondaryGray.600');
	return (
		<Box pt={{ base: '130px', md: '80px', xl: '80px' }}>
			<Card p='20px'>
				<Text color={textColor} fontSize='lg' fontWeight='700'>
					Dashboard
				</Text>
				<Text color={subtle} mt='8px'>
					Nothing here yet.
				</Text>
			</Card>
		</Box>
	);
}
